#!/usr/bin/env node
// RPL-461 slice 1: attribution-report 집계 계약 테스트.
// 임시 fixture 저장소만 만들고, 저장소 로컬 config에만 가짜 사용자 값을 둔다. 전역 Git 설정은 건드리지 않는다.
// 종료 시 임시 디렉터리를 삭제한다.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { classifyEmail, parseCommits, redactName, summarize } from "./attribution-report.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const reportScript = path.join(root, "scripts", "attribution-report.mjs");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "attribution-report-"));
process.on("exit", () => fs.rmSync(tmp, { recursive: true, force: true }));

// 1. 순수 함수: 이메일은 종류만 분류하고 이메일 형태 이름은 가린다.
assert.equal(classifyEmail(""), "없음");
assert.equal(classifyEmail("1+owner@users.noreply.github.com"), "noreply");
assert.equal(classifyEmail("noreply@anthropic.com"), "noreply");
assert.equal(classifyEmail("person@example.invalid"), "기타");
assert.equal(redactName("someone@example.invalid"), "[이메일 형태 이름 비공개]");
assert.equal(redactName("  Fixture Writer "), "Fixture Writer");

// 2. fixture 저장소: 커밋 3종 (사람 공동 기여 trailer / 모델 trailer만 / trailer 없음)
const repo = path.join(tmp, "repo");
fs.mkdirSync(repo);
const emptyGlobalConfig = path.join(tmp, "empty-gitconfig");
fs.writeFileSync(emptyGlobalConfig, "");
const baseEnv = {
  ...process.env,
  HOME: tmp,
  GIT_CONFIG_GLOBAL: emptyGlobalConfig,
  GIT_CONFIG_NOSYSTEM: "1",
};

function git(args, extraEnv = {}) {
  const r = spawnSync("git", args, { cwd: repo, env: { ...baseEnv, ...extraEnv }, encoding: "utf8" });
  assert.equal(r.status, 0, `git ${args[0]} 실패`);
  return r.stdout;
}

git(["init", "-q"]);
git(["config", "user.name", "Fixture Local"]);
git(["config", "user.email", "fixture-local@example.invalid"]);
git(["config", "commit.gpgsign", "false"]);

const msgPath = path.join(tmp, "msg.txt");
function commit(message, author, committer = author) {
  fs.writeFileSync(msgPath, message);
  fs.appendFileSync(path.join(repo, "log.txt"), `${message.split("\n")[0]}\n`);
  git(["add", "log.txt"]);
  git(["commit", "-q", "-F", msgPath], {
    GIT_AUTHOR_NAME: author.name,
    GIT_AUTHOR_EMAIL: author.email,
    GIT_COMMITTER_NAME: committer.name,
    GIT_COMMITTER_EMAIL: committer.email,
  });
}

// A: 사람 공동 기여 trailer + 세션 trailer (Owner 주소는 noreply 형태)
commit(
  [
    "fixture: 사람 공동 기여 trailer 포함",
    "",
    "본문 한 줄.",
    "",
    "Co-authored-by: Fixture Owner <000000+fixture-owner@users.noreply.github.com>",
    "Claude-Session: https://example.invalid/session/fixture",
  ].join("\n"),
  { name: "Fixture Writer", email: "writer@example.invalid" },
);

// B: 모델 trailer만
commit(
  [
    "fixture: 모델 trailer만",
    "",
    "Co-Authored-By: Claude Haiku 5.5 <noreply@anthropic.com>",
  ].join("\n"),
  { name: "Fixture Runtime", email: "runtime@example.invalid" },
  { name: "Fixture Committer", email: "committer@example.invalid" },
);

// C: trailer 없음
commit("fixture: trailer 없음", { name: "Fixture Writer", email: "writer@example.invalid" });

function runReport(args) {
  return spawnSync(process.execPath, [reportScript, "--repo", repo, ...args], {
    encoding: "utf8",
    env: baseEnv,
  });
}

// 3. JSON 집계 (git log 순서: 최신 → 과거, 즉 C, B, A)
const jsonRun = runReport(["--range", "HEAD", "--json"]);
assert.equal(jsonRun.status, 0, `json 실행 실패: ${jsonRun.stderr}`);
const report = JSON.parse(jsonRun.stdout);
assert.equal(report.summary.commits, 3);
assert.equal(report.summary.withHumanCoAuthor, 1);
assert.equal(report.summary.withModelTrailer, 1);
assert.equal(report.summary.withSessionTrailer, 1);
assert.deepEqual(report.summary.signature, { N: 3 });

const [cCommit, bCommit, aCommit] = report.commits;

// A: 사람 공동 기여 1건, 모델 0건, 세션 있음
assert.equal(aCommit.author, "Fixture Writer");
assert.equal(aCommit.authorEmailDomain, "기타");
assert.deepEqual(aCommit.coAuthoredBy, { total: 1, model: 0, human: 1 });
assert.equal(aCommit.hasModelTrailer, false);
assert.equal(aCommit.hasSessionTrailer, true);

// B: 모델 trailer만, 사람 기여 0건, 세션 없음, committer 이름 분리 확인
assert.equal(bCommit.author, "Fixture Runtime");
assert.equal(bCommit.committer, "Fixture Committer");
assert.deepEqual(bCommit.coAuthoredBy, { total: 1, model: 1, human: 0 });
assert.equal(bCommit.hasModelTrailer, true);
assert.equal(bCommit.hasSessionTrailer, false);

// C: trailer 없음
assert.deepEqual(cCommit.coAuthoredBy, { total: 0, model: 0, human: 0 });
assert.equal(cCommit.hasModelTrailer, false);
assert.equal(cCommit.hasSessionTrailer, false);

// 4. 이메일 비노출: JSON과 텍스트 출력 모두 '@'와 fixture 주소 조각이 없어야 한다.
// 이름(Fixture Writer 등)은 출력돼도 되므로 이메일 조각만 금지 목록에 둔다.
const forbidden = ["@", "writer@", "runtime@", "committer@", "fixture-owner", "example.invalid", "anthropic.com", "users.noreply"];
for (const token of forbidden) {
  assert.ok(!jsonRun.stdout.includes(token), `JSON 출력에 금지 문자열 노출: ${token}`);
}
const textRun = runReport(["--range", "HEAD"]);
assert.equal(textRun.status, 0, `text 실행 실패: ${textRun.stderr}`);
for (const token of forbidden) {
  assert.ok(!textRun.stdout.includes(token), `텍스트 출력에 금지 문자열 노출: ${token}`);
}
assert.ok(textRun.stdout.includes("커밋 범위: HEAD (3개)"));

// 5. 인자 검증: '-'로 시작하는 범위는 git 옵션으로 해석되기 전에 거부한다.
const badRange = runReport(["--range", "--output=/dev/null"]);
assert.notEqual(badRange.status, 0);
const unknownArg = runReport(["--write"]);
assert.equal(unknownArg.status, 2);

// 6. 순수 파서: 빈 입력과 다중 trailer
assert.deepEqual(parseCommits(""), []);
assert.deepEqual(summarize([]).commits, 0);

console.log("test-attribution-report: PASS");
