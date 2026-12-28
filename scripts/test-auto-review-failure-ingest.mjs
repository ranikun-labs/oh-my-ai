#!/usr/bin/env node
// RPL-541 실패 장부 연결 테스트. 임시 저장소·임시 상태 폴더만 쓴다(실제 장부 아님). 네트워크·API 호출 없음.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { renderComment } from "./auto-review-ci.mjs";
import { classifyApiFailure } from "./lib/auto-review-request.mjs";
import { ingestComments, main } from "./auto-review-failure-ingest.mjs";
import { LEDGER_FILE } from "./lib/failure-ledger.mjs";
import { readUserLocalState, resolveUserLocalStateLocation } from "./lib/user-local-state.mjs";

const root = mkdtempSync(join(tmpdir(), "rpl541-ingest-"));
const repo = join(root, "repo");
const stateRoot = join(root, "state");
const SCOPE = "RPL-541";
const HEAD = "a".repeat(40);
const BOT = "github-actions[bot]";
const SECRET_ECHO = "sk-ant-oat01-FAKE-INGEST-SECRET-0009";
const options = { stateRootOverride: stateRoot };
spawnSync("git", ["init", "-q", repo]);

let passed = 0;
function t(name, fn) {
  fn();
  passed += 1;
  console.log(`PASS ${name}`);
}

const CLASS_400 = "- 실패 분류: code / REQUEST_DEFECT / auto-review:request:400";
const CLASS_429 = "- 실패 분류: environment / API_OR_USAGE / auto-review:api:429";

// 실패 코멘트 본문(봇이 쓴 모양). 상태 줄 뒤에 분류 줄을 넣는다.
function botComment(id, classLines = [CLASS_400], { login = BOT, head = HEAD, extra = "" } = {}) {
  return {
    id,
    user: { login },
    body: [`<!-- auto-review-advisory head=${head} -->`, "ADVISORY — 병합 자격 없음, 독립 검수 영수증 아님", "", "- 상태: ERROR (`API 오류 상태 400`)", ...classLines, `- HEAD SHA: ${head}`, extra].join("\n"),
  };
}

function eventsOf() {
  const location = resolveUserLocalStateLocation(repo, LEDGER_FILE, options);
  const text = readUserLocalState(location);
  return text === null ? [] : JSON.parse(text).events;
}

const run = (comments) => ingestComments({ comments, scope: SCOPE, cwd: repo, options });

t("요청 결함 400 두 번(서로 다른 코멘트): 두 번째에 장부 STOP", () => {
  const first = run([botComment(101)]);
  assert.equal(first[0].decision, "RECORDED");
  const second = run([botComment(102)]);
  assert.equal(second[0].decision, "RECORDED");
  assert.equal(second[0].ledger_status, "STOP");
  assert.equal(second[0].occurrences, 2);
  assert.equal(eventsOf().length, 2);
});

t("429(API 한도) 두 번: 장부 기록 0건, environment 로 보고만 한다", () => {
  const before = eventsOf().length;
  const r = run([botComment(201, [CLASS_429]), botComment(202, [CLASS_429])]);
  assert.deepEqual(r.map((x) => x.decision), ["REPORT_ONLY", "REPORT_ONLY"]);
  assert.equal(eventsOf().length, before);
});

t("같은 코멘트 id 를 두 번 넣으면 1건만 기록한다(DUPLICATE)", () => {
  const before = eventsOf().length;
  const r = run([botComment(301), botComment(301)]);
  assert.deepEqual(r.map((x) => x.decision), ["RECORDED", "DUPLICATE"]);
  assert.equal(eventsOf().length, before + 1);
});

t("다른 작성자·마커 위조·마커 중복·분류 줄 없음·형식 오류는 기록 0건", () => {
  const before = eventsOf().length;
  const human = { ...botComment(401), user: { login: "someone" } };
  const forged = { id: 402, user: { login: BOT }, body: `ADVISORY\n<!-- auto-review-advisory head=${HEAD} -->\n- 상태: ERROR (x)\n${CLASS_400}` };
  const dupMarker = botComment(403, [CLASS_400], { extra: `<!-- auto-review-advisory head=${HEAD} -->` });
  const noLine = botComment(404, []);
  const badLine = botComment(405, ["- 실패 분류: code / REQUEST_DEFECT / auto-review:request:400 extra"]);
  const mismatch = botComment(406, ["- 실패 분류: code / API_OR_USAGE / auto-review:request:400"]);
  const r = run([human, forged, dupMarker, noLine, badLine, mismatch]);
  assert.deepEqual(r.map((x) => x.decision), ["SKIPPED", "SKIPPED", "UNKNOWN", "UNKNOWN", "UNKNOWN", "UNKNOWN"]);
  assert.equal(eventsOf().length, before);
});

t("오류 원문과 비밀값 형태는 장부와 결과 출력에 없다", () => {
  const withSecret = botComment(501, [CLASS_400], { extra: `- 상태 사유 원문: Bearer abcdefgh12345678 ${SECRET_ECHO}` });
  const r = run([withSecret]);
  const out = JSON.stringify(r);
  const ledgerText = readFileSync(resolveUserLocalStateLocation(repo, LEDGER_FILE, options).filePath, "utf8");
  for (const text of [out, ledgerText]) {
    assert.ok(!text.includes(SECRET_ECHO), "비밀값 형태가 남음");
    assert.ok(!text.includes("abcdefgh12345678"), "Bearer 값이 남음");
  }
});

t("실제 renderComment 가 만든 실패 코멘트를 읽어 요청 결함만 기록한다(옛 형식 코멘트는 UNKNOWN)", () => {
  const body = renderComment({ status: "ERROR", reason: "API 오류 상태 400", head_sha: HEAD, scope: null,
    failure: { failureClass: "code", kind: "REQUEST_DEFECT", invariantKey: "auto-review:request:400" } });
  const old = renderComment({ status: "ERROR", reason: "응답 검증 실패", head_sha: HEAD, scope: null, failure: null });
  const before = eventsOf().length;
  const r = run([{ id: 601, user: { login: BOT }, body }, { id: 602, user: { login: BOT }, body: old }]);
  assert.deepEqual(r.map((x) => x.decision), ["RECORDED", "UNKNOWN"]);
  assert.equal(eventsOf().length, before + 1);
});

// RPL-541: 분류 함수 → 코멘트 줄 → 가져오기 경로 전체. 404·408·409·425 는 환경 문제라 장부에 쓰지 않고, 400 은 두 번째에 STOP 이다.
// 같은 시험 안의 다른 장부와 섞이지 않도록 이 시험만 새 임시 저장소·상태 폴더를 쓴다.
t("분류 함수→코멘트→가져오기: 404·408·409·425 각 두 번은 기록 0건, 400 두 번은 두 번째에 STOP", () => {
  const repo2 = join(root, "repo2");
  const state2 = join(root, "state2");
  const options2 = { stateRootOverride: state2 };
  spawnSync("git", ["init", "-q", repo2]);
  const chain = (id, status) => {
    const failure = classifyApiFailure({ status });
    return { id, user: { login: BOT }, body: renderComment({ status: "ERROR", reason: `API 오류 상태 ${status}`, head_sha: HEAD, scope: null, failure }) };
  };
  const run2 = (comments) => ingestComments({ comments, scope: SCOPE, cwd: repo2, options: options2 });
  const eventsOf2 = () => {
    const location = resolveUserLocalStateLocation(repo2, LEDGER_FILE, options2);
    const text = readUserLocalState(location);
    return text === null ? [] : JSON.parse(text).events;
  };
  const r404 = run2([chain(701, 404), chain(702, 404)]);
  const r408 = run2([chain(703, 408), chain(704, 408)]);
  const r409 = run2([chain(707, 409), chain(708, 409)]);
  const r425 = run2([chain(709, 425), chain(710, 425)]);
  assert.deepEqual(r404.map((x) => x.decision), ["REPORT_ONLY", "REPORT_ONLY"]);
  assert.deepEqual(r408.map((x) => x.decision), ["REPORT_ONLY", "REPORT_ONLY"]);
  assert.deepEqual(r409.map((x) => x.decision), ["REPORT_ONLY", "REPORT_ONLY"]);
  assert.deepEqual(r425.map((x) => x.decision), ["REPORT_ONLY", "REPORT_ONLY"]);
  assert.equal(eventsOf2().length, 0);
  const r400 = run2([chain(705, 400), chain(706, 400)]);
  assert.equal(r400[0].decision, "RECORDED");
  assert.equal(r400[1].ledger_status, "STOP");
  assert.equal(eventsOf2().length, 2);
});

// RPL-541 후속: 앞뒤 공백이 낀 scope 도 장부 정규화(trim)와 같게 맞춘다. 같은 코멘트는 한 번만 기록돼야 하고 STOP 이 나면 안 된다.
t("scope 앞뒤 공백: \" RPL-541 \" 로 같은 코멘트를 두 번 넣어도 1건만 기록되고 STOP 이 아니다", () => {
  const repo3 = join(root, "repo3");
  const state3 = join(root, "state3");
  const options3 = { stateRootOverride: state3 };
  spawnSync("git", ["init", "-q", repo3]);
  const padded = ingestComments({ comments: [botComment(801)], scope: " RPL-541 ", cwd: repo3, options: options3 });
  const again = ingestComments({ comments: [botComment(801)], scope: " RPL-541 ", cwd: repo3, options: options3 });
  assert.equal(padded[0].decision, "RECORDED");
  assert.equal(again[0].decision, "DUPLICATE");
  const location = resolveUserLocalStateLocation(repo3, LEDGER_FILE, options3);
  const events = JSON.parse(readUserLocalState(location)).events;
  assert.equal(events.length, 1);
  assert.equal(events[0].scope, "RPL-541");
});

t("CLI: 입력 경로가 상대경로면 사용법 오류(2)로 끝나고 아무것도 기록하지 않는다", () => {
  assert.equal(main(["node", "x", "--input", "rel.json", "--scope", SCOPE], {}), 2);
});

rmSync(root, { recursive: true, force: true });
console.log(`OK ${passed} tests`);
