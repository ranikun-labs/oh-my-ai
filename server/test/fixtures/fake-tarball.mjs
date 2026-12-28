// 테스트 전용: 가짜 GitHub(fake-github.mjs)에 압축 묶음 요청(302)과 codeload 내려받기를 더한다. 네트워크를 쓰지 않는다.
import zlib from "node:zlib";
import { fakeGithub } from "./fake-github.mjs";

const pad = body => Buffer.concat([body, Buffer.alloc((512 - (body.length % 512)) % 512)]);

// tar 항목 한 개. prefix: ustar 긴 이름 앞부분.
export function tarEntry(name, content = "", { type = "0", prefix = "" } = {}) {
  const body = Buffer.from(content);
  const h = Buffer.alloc(512);
  h.write(name.slice(0, 100));
  h.write("0000644\0", 100);
  h.write(`${body.length.toString(8).padStart(11, "0")}\0`, 124);
  h.write("        ", 148);
  h.write(type, 156);
  h.write("ustar\x0000", 257);
  h.write(prefix, 345);
  h.write(`${h.reduce((a, b) => a + b, 0).toString(8).padStart(6, "0")}\0 `, 148);
  return Buffer.concat([h, pad(body)]);
}

export function paxRecord(key, value) {
  const rest = ` ${key}=${value}\n`;
  let len = Buffer.byteLength(rest) + 1;
  while (String(len).length + Buffer.byteLength(rest) !== len) len = String(len).length + Buffer.byteLength(rest);
  return `${len}${rest}`;
}

export const TAR_END = Buffer.alloc(1024);
export const ROOT = "acme-repo-abc1234";

// 픽스처 레포의 정상 묶음 항목들(git archive 모양). 100바이트를 넘는 이름은 pax 로 적는다.
export function tarEntries(fixture) {
  const out = [tarEntry("pax_global_header", paxRecord("comment", fixture.commitSha), { type: "g" }), tarEntry(`${ROOT}/`, "", { type: "5" })];
  for (const e of fixture.tree) {
    const name = `${ROOT}/${e.path}`;
    if (Buffer.byteLength(name) > 100) out.push(tarEntry("pax", paxRecord("path", name), { type: "x" }));
    out.push(e.mode === "120000" ? tarEntry(name, "", { type: "2" }) : tarEntry(name, fixture.blobs.get(e.sha)));
  }
  return out;
}

export const pack = entries => zlib.gzipSync(Buffer.concat([...entries, TAR_END]));

/**
 * tarball(fixture, repoKey): 묶음 Buffer 또는 Response 를 만든다(기본은 정상 묶음).
 * redirect(url): 이동 주소를 바꾼다. onTarball(): 302 대신 돌려줄 Response(또는 던질 오류).
 */
export function fakeGithubWithTarball(repos, { tarball = f => pack(tarEntries(f)), redirect = u => u, onTarball, faults } = {}) {
  const base = fakeGithub(repos, { faults });
  const packs = new Map();
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    const m = /^\/repos\/([^/]+\/[^/]+)\/tarball\/(\w+)$/.exec(u.pathname);
    if (u.host === "api.github.com" && !m) return base.fetchImpl(url, init);
    base.record.push({ method: init.method, url: String(url), headers: { ...init.headers }, redirect: init.redirect });
    if (m) {
      if (onTarball) return onTarball(init);
      return new Response(null, { status: 302, headers: { location: redirect(`https://codeload.github.com/${m[1]}/legacy.tar.gz/${m[2]}?secret=in-url`) } });
    }
    const key = u.pathname.split("/").slice(1, 3).join("/");
    const made = packs.get(key) ?? await tarball(repos[key], init);
    if (made instanceof Response) return made;
    packs.set(key, made);
    return new Response(made, { status: 200 });
  };
  return { fetchImpl, record: base.record };
}
