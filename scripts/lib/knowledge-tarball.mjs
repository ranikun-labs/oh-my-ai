// RPL-294: 저장소 압축 묶음(tar.gz)에서 필요한 파일만 꺼낸다. knowledge-github.mjs 만 쓴다.
// 디스크에 풀지 않는다. 꺼낸 파일마다 git blob SHA를 다시 계산해 트리와 대조하고, 하나라도 어긋나면 묶음 전체를 버린다.
// git archive 가 만드는 형식(ustar + pax 긴 이름)만 읽는다. 그 밖의 형식은 거부한다(호출측이 파일별 읽기로 넘어간다).
import crypto from "node:crypto";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import zlib from "node:zlib";

const MB = 1024 * 1024;
// packed: 압축 크기, unpacked: 해제 크기, kept: 메모리에 둘 파일 합, meta: pax 머리말 한 개.
export const TARBALL_LIMITS = Object.freeze({ packed: 16 * MB, unpacked: 64 * MB, kept: 8 * MB, entries: 5000, meta: 64 * 1024 });

// code 는 고정 문자열이다. 로그에 그대로 나가므로 주소·경로·응답 내용을 넣지 않는다.
export class TarballError extends Error {
  constructor(code) {
    super(code);
    this.name = "TarballError";
    this.code = code;
  }
}
const fail = code => { throw new TarballError(code); };

const gitBlobSha = body => crypto.createHash("sha1").update(`blob ${body.length}\0`).update(body).digest("hex");

const BLOCK = 512;
const isZero = buf => buf.every(b => b === 0);
const text = buf => buf.toString("utf8").split("\0", 1)[0];
function octal(buf) {
  const s = text(buf).trim();
  if (!/^[0-7]+$/.test(s)) fail("bad_header");
  return parseInt(s, 8);
}

// 해제된 조각들에서 정확히 n바이트씩 읽는다. keep=false 면 읽고 버린다.
function byteReader(chunks, maxBytes) {
  const it = chunks[Symbol.asyncIterator]();
  let buf = Buffer.alloc(0);
  let total = 0;
  const more = async () => {
    const { done, value } = await it.next();
    if (done) return false;
    total += value.length;
    if (total > maxBytes) fail("unpacked_too_large");
    buf = value;
    return true;
  };
  return {
    async read(n, keep = true) {
      const parts = [];
      while (n > 0) {
        if (buf.length === 0 && !(await more())) fail("truncated");
        const piece = buf.subarray(0, n);
        buf = buf.subarray(piece.length);
        n -= piece.length;
        if (keep) parts.push(piece);
      }
      return Buffer.concat(parts);
    },
    // 끝 표시 뒤에는 0만 올 수 있다. 끝까지 읽어야 gzip 검사합도 확인된다.
    async expectZeroTail() {
      do {
        if (!isZero(buf)) fail("data_after_end");
      } while (await more());
    },
  };
}

// pax 머리말("길이 키=값\n" 반복)에서 긴 경로를 찾는다.
function paxPath(body) {
  let path = null;
  for (let i = 0; i < body.length;) {
    const space = body.indexOf(" ", i);
    const end = i + Number(body.toString("latin1", i, space));
    if (!(space > i && end > space && end <= body.length)) fail("bad_header");
    const record = body.toString("utf8", space + 1, end - 1);
    if (record.startsWith("path=")) path = record.slice(5);
    i = end;
  }
  return path;
}

function checkSum(h) {
  let sum = 0;
  for (let i = 0; i < BLOCK; i++) sum += i >= 148 && i < 156 ? 32 : h[i];
  if (sum !== octal(h.subarray(148, 156))) fail("bad_header");
}

async function parseTar(chunks, needed, limits) {
  const reader = byteReader(chunks, limits.unpacked);
  const files = new Map();
  const seen = new Set();
  let root = null;
  let longPath = null;
  let entries = 0;
  for (;;) {
    const h = await reader.read(BLOCK);
    if (isZero(h)) break;
    checkSum(h);
    if (++entries > limits.entries) fail("too_many_entries");
    const type = String.fromCharCode(h[156] || 48);
    const size = octal(h.subarray(124, 136));
    const pad = (BLOCK - (size % BLOCK)) % BLOCK;

    // g: 묶음 전체 설명(커밋 표시), x: 다음 항목의 긴 경로.
    if (type === "g" || type === "x") {
      if (size > limits.meta) fail("meta_too_large");
      const body = await reader.read(size);
      if (type === "x") longPath = paxPath(body);
      await reader.read(pad, false);
      continue;
    }
    if (!"0125".includes(type)) fail("unsupported_type");

    const prefix = text(h.subarray(345, 500));
    const name = longPath ?? (prefix ? `${prefix}/` : "") + text(h.subarray(0, 100));
    longPath = null;
    const segs = name.replace(/\/$/, "").split("/");
    if (/[\\\0]/.test(name) || segs.some(s => s === "" || s === "." || s === "..")) fail("unsafe_path");
    root ??= segs[0];
    if (segs[0] !== root) fail("multiple_roots");
    const rel = segs.slice(1).join("/");
    if (seen.has(rel)) fail("duplicate_entry");
    seen.add(rel);

    const want = needed.get(rel);
    if (want) {
      if (type !== "0") fail("needed_not_regular");
      // 크기를 먼저 맞춰 봐야 메모리에 두는 양이 트리에서 확인한 합을 넘지 않는다.
      if (size !== want.size) fail("blob_mismatch");
      const body = await reader.read(size);
      if (gitBlobSha(body) !== want.sha) fail("blob_mismatch");
      files.set(rel, body);
    }
    await reader.read(want ? pad : size + pad, false);
  }
  if (!isZero(await reader.read(BLOCK))) fail("bad_header");
  await reader.expectZeroTail();
  if (files.size !== needed.size) fail("missing_file");
  return files;
}

/**
 * 압축 묶음을 흘려 읽어 needed 의 파일만 돌려준다.
 * body: 웹 ReadableStream(fetch 응답 본문). needed: Map<경로, { sha, size }>. signal: 중단 신호(시간 제한).
 * 반환: Map<경로, Buffer>. 실패: TarballError. 중단인지는 호출측이 signal.aborted 로 구분한다.
 */
export async function readTarball(body, { needed, signal, limits = TARBALL_LIMITS }) {
  let packed = 0;
  try {
    return await pipeline(
      Readable.fromWeb(body),
      async function* countPacked(chunks) {
        for await (const c of chunks) {
          packed += c.length;
          if (packed > limits.packed) fail("packed_too_large");
          yield c;
        }
      },
      zlib.createGunzip(),
      chunks => parseTar(chunks, needed, limits),
      { signal },
    );
  } catch (e) {
    if (e instanceof TarballError) throw e;
    throw new TarballError(String(e?.code).startsWith("Z_") ? "bad_gzip" : "network_error");
  }
}
