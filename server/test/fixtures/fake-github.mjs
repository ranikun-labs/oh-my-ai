// 테스트 전용 가짜 GitHub API. 네트워크를 쓰지 않는다. fetch 대신 주입해서 쓴다.
// 기록: 모든 호출의 method·URL·헤더를 record 배열에 남긴다(GET 외 호출 0건 검사용).
import crypto from "node:crypto";
import { buildManifestFromSource, serializeManifest, MANIFEST_FILE } from "../../../scripts/lib/knowledge-core.mjs";
import { compileGitignore, isGitignored } from "../../../scripts/lib/knowledge-github.mjs";

export const sha1 = text => crypto.createHash("sha1").update(text).digest("hex");

const SKIP = new Set([".git", "node_modules", "source-inputs", "templates", ".github"]);

// files: { "경로": "본문" }. symlinks: ["경로"] (본문 없이 120000 모드로 넣는다).
// manifest: "auto"(코어로 만든 정상 목록), "missing"(파일 없음), 문자열(그대로 커밋된 내용).
export function buildRepoFixture({ files, branch = "main", manifest = "auto", truncated = false, symlinks = [], visibility = "public" }) {
  const blobs = new Map();
  const tree = [];
  const put = (path, content, mode = "100644") => {
    const sha = sha1(`blob ${Buffer.byteLength(content)}\0${content}`); // 실제 git blob SHA
    blobs.set(sha, content);
    tree.push({ path, mode, type: "blob", sha, size: Buffer.byteLength(content) });
  };
  for (const [path, content] of Object.entries(files)) put(path, content);
  for (const path of symlinks) {
    tree.push({ path, mode: "120000", type: "blob", sha: sha1(`link:${path}`), size: 3 });
  }
  // 해석 못 하는 .gitignore 픽스처는 자동 목록 계산에서만 무시 규칙을 비운다(실제 판정은 어댑터가 실패시킨다).
  let rules = [];
  try {
    rules = files[".gitignore"] !== undefined ? compileGitignore(files[".gitignore"]) : [];
  } catch {
    rules = [];
  }
  if (manifest === "auto") {
    const mdPaths = Object.keys(files).filter(p => {
      const parts = p.split("/");
      return p.toLowerCase().endsWith(".md") && !parts.slice(0, -1).some(d => SKIP.has(d)) && !isGitignored(rules, p);
    });
    const source = {
      listMarkdown: () => mdPaths.sort(),
      readFile: rel => files[rel],
      exists: rel => rel in files,
      isIgnored: () => false,
    };
    const built = buildManifestFromSource(source);
    if (built.errors.length) throw new Error(`fixture 구조 오류: ${built.errors.join("; ")}`);
    put(MANIFEST_FILE, serializeManifest(built.manifest));
  } else if (manifest !== "missing") {
    put(MANIFEST_FILE, manifest);
  }
  const commitSha = sha1(`commit:${branch}:${tree.map(t => t.sha).join(",")}`);
  const treeSha = sha1(`tree:${branch}:${tree.map(t => t.sha).join(",")}`);
  return { branch, commitSha, treeSha, tree, blobs, truncated, visibility };
}

function hang(signal) {
  return new Promise((_, reject) => {
    signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })));
  });
}

const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

// repos: { "owner/repo": fixture }. faults: { "경로 접두사": { status, body, headers } | { hang: true } | { networkError: true } }
export function fakeGithub(repos, { faults = {}, record = [] } = {}) {
  const fetchImpl = async (url, init = {}) => {
    record.push({ method: init.method, url: String(url), headers: { ...(init.headers ?? {}) } });
    const u = new URL(url);
    const p = u.pathname;
    for (const [prefix, fault] of Object.entries(faults)) {
      if (!(p + u.search).startsWith(prefix)) continue;
      if (fault.hang) return hang(init.signal);
      if (fault.networkError) throw new TypeError("fetch failed");
      return new Response(fault.body ?? "", { status: fault.status, headers: fault.headers ?? {} });
    }
    // 레포 메타데이터(공개 여부 확인용). visibility 기본은 public.
    const meta = /^\/repos\/([^/]+)\/([^/]+)$/.exec(p);
    if (meta) {
      const info = repos[`${meta[1]}/${meta[2]}`];
      if (!info) return json(404, { message: "Not Found" });
      return json(200, { full_name: `${meta[1]}/${meta[2]}`, private: info.visibility !== "public", visibility: info.visibility });
    }
    const m = /^\/repos\/([^/]+)\/([^/]+)\/git\/(.+)$/.exec(p);
    if (!m) return json(404, { message: "Not Found" });
    const fixture = repos[`${m[1]}/${m[2]}`];
    if (!fixture) return json(404, { message: "Not Found" });
    const rest = m[3];
    if (rest.startsWith("ref/heads/")) {
      const branch = decodeURIComponent(rest.slice("ref/heads/".length));
      if (branch !== fixture.branch) return json(404, { message: "Not Found" });
      return json(200, { ref: `refs/heads/${branch}`, object: { type: "commit", sha: fixture.commitSha } });
    }
    if (rest === `commits/${fixture.commitSha}`) return json(200, { sha: fixture.commitSha, tree: { sha: fixture.treeSha } });
    // GitHub는 트리 자리에 커밋 SHA도 받는다.
    if (rest === `trees/${fixture.commitSha}` || rest === `trees/${fixture.treeSha}?recursive=1` || rest === `trees/${fixture.treeSha}`) {
      return json(200, { sha: fixture.treeSha, truncated: fixture.truncated, tree: fixture.tree });
    }
    if (rest.startsWith("blobs/")) {
      const sha = rest.slice("blobs/".length);
      if (!fixture.blobs.has(sha)) return json(404, { message: "Not Found" });
      return json(200, { encoding: "base64", content: Buffer.from(fixture.blobs.get(sha)).toString("base64") });
    }
    return json(404, { message: "Not Found" });
  };
  return { fetchImpl, record };
}
