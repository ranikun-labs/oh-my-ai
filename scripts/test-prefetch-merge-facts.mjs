#!/usr/bin/env node
// RPL-533 Delta N-3: PR 사실 읽기는 자식 프로세스에서 동시에 수행하고, 필수 항목이 하나라도 실패하면 null(거부)이다.
// gh 대역(node 스크립트)이 엔드포인트별 응답을 돌려준다. 네트워크에 닿지 않는다.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const LIB = pathToFileURL(path.join(HERE, "lib", "merge-boundary.mjs")).href;
const REPO = "ranikun-labs/oh-my-ai";
const HEAD = "a".repeat(40);
const BASE = "b".repeat(40);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "rpl533-prefetch-"));
const stubDir = path.join(tmp, "bin");
fs.mkdirSync(stubDir);
const STUB = `#!/usr/bin/env node
const ep = process.argv[3] ?? "";
const fail = process.env.STUB_FAIL_COMPARE === "1";
const detail = { state: "open", title: "t", user: { login: "x" }, mergeable: true, mergeable_state: "clean", changed_files: 1,
  base: { ref: "dev", sha: "${BASE}", repo: { full_name: "${REPO}" } }, head: { ref: "feat/x", sha: "${HEAD}", repo: { full_name: "${REPO}" } } };
let out;
if (ep.includes("/compare/")) { if (fail) process.exit(1); out = "ahead\\n"; }
else if (ep.endsWith("/git/matching-refs/heads/main")) out = JSON.stringify([{ ref: "refs/heads/main", object: { type: "commit", sha: "${BASE}" } }]);
else if (ep.endsWith("/pulls/644/files")) out = "docs/a.md\\t\\n";
else if (ep.endsWith("/pulls/644")) out = JSON.stringify(detail);
else if (ep.includes("/issues/644/comments")) out = "[]";
else if (ep.includes("/check-runs")) out = JSON.stringify({ total_count: 0, check_runs: [] });
else process.exit(1);
process.stdout.write(out);
`;
fs.writeFileSync(path.join(stubDir, "gh"), STUB, { mode: 0o755 });
const env = { ...process.env, PATH: `${stubDir}:${process.env.PATH}` };

// 자식 프로세스에서 4.2초 뒤에 읽는다(예산을 켜지 않은 상태, pr-finish 와 같은 조건).
const code = (extraEnv) => `
  const m = await import(${JSON.stringify(LIB)});
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 4200);
  const r = m.prefetchMergeFacts(${JSON.stringify(REPO)}, 644, ${JSON.stringify(HEAD)}, process.cwd(), process.env);
  console.log(JSON.stringify(r === null ? null : { headSha: r.facts.headSha, baseRef: r.facts.baseRef, files: r.facts.files.length, comments: r.comments, checksType: typeof r.checks }));
`;
const run = (extraEnv) => spawnSync(process.execPath, ["--input-type=module", "-e", code()], { cwd: tmp, encoding: "utf8", env: { ...env, ...extraEnv }, timeout: 30000 });

const ok = run({});
assert.equal(ok.status, 0, ok.stderr);
const got = JSON.parse(ok.stdout.trim());
assert.deepEqual(got, { headSha: HEAD, baseRef: "dev", files: 1, comments: [], checksType: "object" }, "4초 뒤에도 자식 읽기가 PR 사실·코멘트·체크를 돌려줘야 한다");
console.log("ok - 예산을 켜지 않은 프로세스에서 4초 뒤에도 PR 사실 동시 읽기가 값을 돌려준다");

const bad = run({ STUB_FAIL_COMPARE: "1" });
assert.equal(bad.status, 0, bad.stderr);
assert.equal(bad.stdout.trim(), "null", "필수 항목(비교) 실패는 null(거부)이어야 한다");
console.log("ok - 필수 읽기(비교) 하나가 실패하면 사실을 주지 않는다(null)");

fs.rmSync(tmp, { recursive: true, force: true });
console.log("all 2 groups passed");
