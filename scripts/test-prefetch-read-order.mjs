#!/usr/bin/env node
// RPL-533 R3-2: PR 사실 읽기 순서. 파일 목록은 첫 PR 상세가 끝난 뒤에 시작하고, 재확인 PR 상세는 파일 목록·비교가 끝난 뒤에 시작한다.
// gh 대역이 호출의 시작(start)과 끝(end)을 로그에 남긴다. 네트워크에 닿지 않는다.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readAll } from "./lib/merge-boundary-reads.mjs";

const REPO = "ranikun-labs/oh-my-ai";
const PR = 644;
const HEAD = "a".repeat(40);
const BASE = "b".repeat(40);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "rpl533-read-order-"));
const logFile = path.join(tmp, "calls.log");
const stubDir = path.join(tmp, "bin");
fs.mkdirSync(stubDir);
fs.writeFileSync(path.join(stubDir, "gh"), `#!/usr/bin/env node
const fs = require("node:fs");
const ep = process.argv[3] ?? "";
const log = (line) => fs.appendFileSync(${JSON.stringify(logFile)}, line + "\\n");
log("start " + ep);
const detail = { state: "open", title: "t", user: { login: "x" }, mergeable: true, mergeable_state: "clean", changed_files: 1,
  base: { ref: "dev", sha: "${BASE}", repo: { full_name: "${REPO}" } }, head: { ref: "feat/x", sha: "${HEAD}", repo: { full_name: "${REPO}" } } };
let out;
if (ep.includes("/compare/")) out = "ahead\\n";
else if (ep.endsWith("/git/matching-refs/heads/main")) out = JSON.stringify([{ ref: "refs/heads/main", object: { type: "commit", sha: "${BASE}" } }]);
else if (ep.endsWith("/pulls/${PR}/files")) out = "docs/a.md\\t\\n";
else if (ep.endsWith("/pulls/${PR}")) out = JSON.stringify(detail);
else if (ep.includes("/issues/${PR}/comments")) out = "[]";
else if (ep.includes("/check-runs")) out = JSON.stringify({ total_count: 0, check_runs: [] });
else process.exit(1);
log("end " + ep);
process.stdout.write(out);
`, { mode: 0o755 });
process.env.PATH = `${stubDir}:${process.env.PATH}`;

const r = await readAll(REPO, PR, HEAD, 10000);
assert.equal(r.ok, true, JSON.stringify(r));
const lines = fs.readFileSync(logFile, "utf8").trim().split("\n");
const detailUrl = `repos/${REPO}/pulls/${PR}`;
const filesEp = `repos/${REPO}/pulls/${PR}/files`;
const at = (line) => lines.indexOf(line);
const startsOf = (ep) => lines.map((l, i) => (l === `start ${ep}` ? i : -1)).filter((i) => i >= 0);
const endIdx = (ep) => at(`end ${ep}`);
const detailStarts = startsOf(detailUrl);
const compareEp = lines.find((l) => l.startsWith("start ") && l.includes("/compare/")).slice("start ".length);
assert.equal(detailStarts.length, 2, `PR 상세는 처음과 재확인, 두 번 읽어야 한다: ${JSON.stringify(lines)}`);
const firstDetailEnd = endIdx(detailUrl);
assert.ok(startsOf(filesEp)[0] > firstDetailEnd, `파일 목록은 첫 PR 상세가 끝난 뒤에 시작해야 한다: ${JSON.stringify(lines)}`);
assert.ok(startsOf(compareEp)[0] > firstDetailEnd, `비교는 첫 PR 상세가 끝난 뒤에 시작해야 한다: ${JSON.stringify(lines)}`);
assert.ok(detailStarts[1] > endIdx(filesEp) && detailStarts[1] > endIdx(compareEp), `재확인 PR 상세는 파일 목록·비교가 끝난 뒤에 시작해야 한다: ${JSON.stringify(lines)}`);
console.log("ok - 파일 목록·비교는 첫 PR 상세가 끝난 뒤, 재확인 PR 상세는 파일 목록·비교가 끝난 뒤에 시작한다");

fs.rmSync(tmp, { recursive: true, force: true });
console.log("all 1 groups passed");
