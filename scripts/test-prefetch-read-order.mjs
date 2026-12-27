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

// RPL-401: 등록된 선택 검사가 실제로 cancelled 일 때만 규칙·이전 시도를 한 번씩 읽는다(그 밖에는 추가 읽기 0회).
{
  const OPT = "sample-optional";
  const checksFile = path.join(tmp, "checks.json");
  const modeFile = path.join(tmp, "mode");
  fs.writeFileSync(path.join(stubDir, "gh"), `#!/usr/bin/env node
const fs = require("node:fs");
const ep = process.argv[3] ?? "";
fs.appendFileSync(${JSON.stringify(logFile)}, ep + "\\n");
const mode = fs.readFileSync(${JSON.stringify(modeFile)}, "utf8");
const checks = fs.readFileSync(${JSON.stringify(checksFile)}, "utf8");
const detail = { state: "open", base: { ref: "dev", sha: "${BASE}" }, head: { ref: "feat/x", sha: "${HEAD}" } };
const extra = (body) => {
  if (mode === "slow") { setTimeout(() => {}, 60000); return; }
  if (mode === "fail") process.exit(1);
  process.stdout.write(mode === "broken" ? "[{" : body);
};
if (ep.includes("/rules/branches/")) extra(JSON.stringify([{ type: "deletion" }]));
else if (ep.includes("filter=all")) extra(checks);
else if (ep.includes("/check-runs")) process.stdout.write(checks);
else if (ep.includes("/compare/")) process.stdout.write("ahead\\n");
else if (ep.includes("/git/matching-refs/")) process.stdout.write("[]");
else if (ep.endsWith("/files")) process.stdout.write("docs/a.md\\t\\n");
else if (ep.includes("/comments")) process.stdout.write("[]");
else process.stdout.write(JSON.stringify(detail));
`, { mode: 0o755 });
  const failures = [];
  const read = async (conclusion, names, { mode = "ok", budget = 10000 } = {}) => {
    fs.writeFileSync(logFile, "");
    fs.writeFileSync(modeFile, mode);
    fs.writeFileSync(checksFile, JSON.stringify({ total_count: 1, check_runs: [{ id: 3, name: OPT, status: "completed", conclusion }] }));
    const r = await readAll(REPO, PR, HEAD, budget, [], names);
    const eps = fs.readFileSync(logFile, "utf8").trim().split("\n");
    return { r, extra: eps.filter((e) => e.includes("/rules/branches/") || e.includes("filter=all")) };
  };
  const check = async (name, fn) => {
    try { await fn(); console.log(`ok - ${name}`); } catch (e) { failures.push(name); console.log(`not ok - ${name}: ${String(e.message).split("\n")[0]}`); }
  };
  await check("등록된 검사가 cancelled 면 규칙과 이전 시도를 한 번씩만 읽는다", async () => {
    const { r, extra } = await read("cancelled", [OPT]);
    assert.equal(r.ok, true);
    assert.deepEqual(extra.sort(), [`repos/${REPO}/commits/${HEAD}/check-runs?filter=all&per_page=100`, `repos/${REPO}/rules/branches/dev?per_page=100`]);
    assert.equal(r.optional.baseRef, "dev");
    assert.deepEqual(r.optional.rules, [{ type: "deletion" }]);
    assert.equal(r.optional.attempts.total_count, 1);
  });
  await check("목록이 비었거나 다른 이름이거나 취소가 아니면 추가 읽기가 0회다", async () => {
    for (const [c, names] of [["cancelled", []], ["cancelled", ["other"]], ["success", [OPT]], ["failure", [OPT]]]) {
      const { r, extra } = await read(c, names);
      assert.equal(r.ok, true);
      assert.deepEqual(extra, []);
      assert.equal(r.optional, null);
    }
  });
  await check("추가 읽기가 실패하거나 깨져도 다시 읽지 않고 나머지 사실은 그대로 준다", async () => {
    for (const mode of ["fail", "broken"]) {
      const { r, extra } = await read("cancelled", [OPT], { mode });
      assert.equal(r.ok, true);
      assert.equal(extra.length, 2);
      assert.deepEqual([r.optional.rules, r.optional.attempts], [null, null]);
    }
  });
  await check("추가 읽기가 느려도 상한에서 끊고 PR 재확인까지 예산 안에 끝낸다", async () => {
    const t = Date.now();
    const { r } = await read("cancelled", [OPT], { mode: "slow", budget: 3400 });
    assert.equal(r.ok, true, r.error);
    assert.deepEqual([r.optional.rules, r.optional.attempts], [null, null]);
    assert.ok(Date.now() - t < 3400, `${Date.now() - t}ms`);
  });
  assert.deepEqual(failures, [], `RPL-401 추가 읽기 실패 ${failures.length}건`);
}

fs.rmSync(tmp, { recursive: true, force: true });
console.log("all 5 groups passed");
