#!/usr/bin/env node
// RPL-401: 신뢰 작성자의 검수 판정 댓글이 정해진 형식과 달라도 조용히 무시되지 않고 거부되는지 확인한다.
// 무관한 댓글과 이전 HEAD 의 기록은 계속 무시하고, 새 정상 기록이 오면 풀려야 한다. 네트워크·시각에 의존하지 않는다.
import assert from "node:assert/strict";
import { parseReviewRecord, requiredReviewProblem } from "./lib/merge-boundary.mjs";

const S = "0123456789abcdef0123456789abcdef01234567"; // 병합 대상 HEAD
const O = "fedcba9876543210fedcba9876543210fedcba98"; // 이전 HEAD
const SHORT = S.slice(0, 7);
const tail = "\nWriter: ai-writer\nReviewer: ai-reviewer";
const rec = (review, head = S) => `Review: ${review}\nHEAD: ${head}${tail}`;
const C = (body, author_association = "MEMBER", extra = {}) => ({ body, author_association, ...extra });
const PASS = C(rec("MERGE_READY"));
const judge = (comments) => requiredReviewProblem({ repo: "ranikun-labs/oh-my-ai", pr: 1, sha: S, branchPolicy: {}, force: true, listComments: () => comments });
const passes = (comments) => judge(comments) === null;

// 1. 사례별 기대 판정. after(...)는 정상 통과 기록 뒤에 그 댓글이 달린 경우다.
const after = (body, ...more) => [PASS, C(body), ...more];
const REFUSE = {
  "정상 형식 CHANGES_REQUIRED": after(rec("CHANGES_REQUIRED")),
  "정상 형식 CHANGES_REQUESTED": after(rec("CHANGES_REQUESTED")),
  "정상 형식 병합 불가": after(rec("병합 불가")),
  "정상 형식 FAIL": after(rec("FAIL")),
  "판정 키 FAIL": after(`판정: FAIL\nHEAD: ${S}`),
  "판정 앞 기호": after(rec("❌ BLOCKED")),
  "Review 빈 값": after(rec("")),
  "판정 빈 값": after(`판정:\nHEAD: ${S}`),
  "판정 키만 있는 MERGE_READY": after(`판정: MERGE_READY\nHEAD: ${S}`),
  "HEAD 값 백틱": after(rec("CHANGES_REQUIRED", `\`${S}\``)),
  "굵은 글씨 라벨": after(`**Review:** BLOCKED\n**HEAD:** ${S}${tail}`),
  "목록 기호": after(`- Review: BLOCKED\n- HEAD: ${S}${tail}`),
  "목록 기호 MERGE_READY": after(`- Review: MERGE_READY\n- HEAD: ${S}${tail}`),
  "HEAD 값 뒤 설명": after(rec("CHANGES_REQUIRED", `${S} (재검수 필요)`)),
  "대문자 SHA": after(rec("CHANGES_REQUIRED", S.toUpperCase())),
  "HEAD 빈 값": after(rec("CHANGES_REQUIRED", "")),
  "HEAD 줄 없음": after("Review: CHANGES_REQUIRED"),
  "HEAD 줄 없음, 띄어 쓴 판정": after("Review: CHANGES REQUIRED"),
  "HEAD 줄 없는 MERGE_READY": after(`Review: MERGE_READY${tail}`),
  "HEAD 미정": after(rec("BLOCKED", "미정")),
  "HEAD 가 SHA 아님": after("Review: BLOCKED\nHEAD: not-a-sha"),
  "HEAD 가 날짜뿐": after("Review: BLOCKED\nHEAD: 최신(20261229)"),
  "HEAD 자리표시자와 판정 하나": after("Review: BLOCKED\nHEAD: <전체 SHA>"),
  "HEAD 에 이전 SHA 와 대상 SHA": after(rec("BLOCKED", `${O} ${S}`)),
  "Review 값 뒤 기호": after(rec("MERGE_READY ✅")),
  "코드 블록": after("```\n" + rec("CHANGES_REQUIRED") + "\n```"),
  "전각 콜론": after(`Review： CHANGES_REQUIRED\nHEAD： ${S}`),
  "콜론 앞 공백": after(`Review : CHANGES_REQUIRED\nHEAD : ${S}`),
  "제목 기호": after(`## Review: BLOCKED\n## HEAD: ${S}`),
  "번호 목록": after(`1. Review: BLOCKED\n2. HEAD: ${S}`),
  "소문자": after(`review: blocked\nhead: ${S}`),
  "표(콜론 있음)": after(`| Review: | BLOCKED |\n| HEAD: | ${S} |`),
  "표(콜론 없음)": after(`| Review | BLOCKED |\n| HEAD | ${S} |`),
  "표와 짧은 SHA": after(`| 항목 | 값 |\n|---|---|\n| Review | BLOCKED |\n| HEAD | ${SHORT} |`),
  "두 판정을 함께 적은 값과 짧은 SHA": after(`Review: CHANGES_REQUIRED | 이전 MERGE_READY\nHEAD: ${SHORT}`),
  "자동 검수 표식을 본문에서 언급": after(`Review: BLOCKED\nHEAD: ${SHORT}\n참고 <!-- auto-review-advisory head=x -->`),
  "자동 검수 표식 언급과 목록 기호": after(`- Review: BLOCKED\n- HEAD: ${SHORT}\n참고 <!-- auto-review-advisory head=x -->`),
  "한 댓글에 두 기록(부정 먼저)": [C(`${rec("CHANGES_REQUIRED")}\n---\n${rec("MERGE_READY")}`)],
  "한 댓글에 두 기록(통과 먼저)": [C(`${rec("MERGE_READY")}\n---\n${rec("CHANGES_REQUIRED")}`)],
  "통과 기록 안의 다른 판정": [C(`${PASS.body}\n판정: CHANGES_REQUIRED`)],
  "이전 HEAD 통과 기록만": [C(rec("MERGE_READY", O))],
  "짧은 SHA 통과 기록만": [C(rec("MERGE_READY", SHORT))],
  "굵은 글씨 통과 기록만": [C(`**Review: MERGE_READY**\nHEAD: ${S}${tail}`)],
  "목록 통과 기록만": [C(`- Review: MERGE_READY\n- HEAD: ${S}${tail}`)],
  "Writer 와 Reviewer 가 같음": after(`Review: MERGE_READY\nHEAD: ${S}\nWriter: a\nReviewer: A`),
  "형식이 다른 통과 댓글로는 풀리지 않음": after("- Review: BLOCKED", C(`- Review: MERGE_READY\n- HEAD: ${S}`)),
  // 짧은 HEAD 한 줄 완화의 경계: 다른 줄이 하나라도 있으면 기존대로 거부한다.
  "짧은 HEAD 와 무관한 Review 문장": after(`HEAD: ${SHORT}\nReview: 확인했습니다`),
  "짧은 HEAD 와 검수 결과": after(`검수 결과: BLOCKED\nHEAD: ${SHORT}`),
  "짧은 HEAD 와 결과": after(`HEAD: ${SHORT}\n결과: FAIL`),
  "짧은 HEAD 와 다른 줄": after(`HEAD: ${SHORT}\nCI: 성공`),
  "짧은 HEAD 값 뒤 설명과 판정": after(`HEAD: ${SHORT}\n판정: BLOCKED`),
};
const ALLOW = {
  "정상 통과 기록": [PASS],
  "인용한 기록": after(`> Review: CHANGES_REQUIRED\n> HEAD: ${S}`),
  "무관한 Review 문장": after("Review: 확인했습니다"),
  "무관한 HEAD 문장": after("HEAD: 최신"),
  "무관한 Review·HEAD 문장": after("Review: 확인했습니다\nHEAD: 최신"),
  "무관한 판정 문장": after("판정: 보류 검토 중"),
  "신뢰하지 않는 작성자": [PASS, C(rec("CHANGES_REQUIRED"), "NONE")],
  "이전 HEAD 통과 기록": after(rec("MERGE_READY", O)),
  "이전 HEAD 부정 기록": after(rec("CHANGES_REQUIRED", O)),
  "이전 HEAD 부정 기록과 설명": after(rec("BLOCKED", `${O} (이전 HEAD)`)),
  "이전 HEAD 표": after(`| Review | BLOCKED |\n| HEAD | ${O} |`),
  "이전 HEAD 가 숫자만인 SHA": after(rec("BLOCKED", "9".repeat(40))),
  "형식 안내 예시": after("Review: MERGE_READY | CHANGES_REQUIRED | BLOCKED | NOT_RUN | SKIPPED\nHEAD: <전체 SHA>\nWriter: <Writer 식별자>\nReviewer: <Reviewer 식별자>"),
  "자동 검수 댓글": after(`<!-- auto-review-advisory head=${S} -->\n- verdict: \`CHANGES_REQUIRED\``),
  "같은 판정 반복": [C(`Review: MERGE_READY\nHEAD: ${S}\nReview: MERGE_READY${tail}`)],
  "같은 판정과 설명": [C(`${PASS.body}\n판정: MERGE_READY — 지적 없음`)],
  "같은 HEAD 줄 반복": [C(`${PASS.body}\nHEAD: ${S}`)],
  "본문의 NOT_RUN 설명": [C(`${PASS.body}\nCI: NOT_RUN\n- NOT_RUN: 실제 세션`)],
  "짧은 HEAD 한 줄뿐": after(`HEAD: ${SHORT}`),
  "짧은 HEAD 한 줄과 빈 줄": after(`\nHEAD: ${SHORT}\n\n`),
  "해제: 짧은 SHA 부정 기록 뒤 새 통과": [C(rec("CHANGES_REQUIRED", SHORT)), PASS],
  "해제: 정상 부정 기록 뒤 새 통과": after(rec("CHANGES_REQUIRED"), PASS),
  "해제: CHANGES_REQUESTED 뒤 새 통과": after(rec("CHANGES_REQUESTED"), PASS),
  "해제: 형식이 다른 부정 기록 뒤 새 통과": after("**Review:** BLOCKED", PASS),
};
const wrong = [
  ...Object.entries(REFUSE).filter(([, c]) => passes(c)).map(([n]) => `거부해야 하는데 통과: ${n}`),
  ...Object.entries(ALLOW).filter(([, c]) => !passes(c)).map(([n]) => `통과해야 하는데 거부: ${n}`),
];
assert.deepEqual(wrong, []);
console.log(`ok - 사례 ${Object.keys(REFUSE).length + Object.keys(ALLOW).length}건이 기대 판정과 같다`);

// 2. 거부 문구에 이유, 댓글 링크, 푸는 법이 있다.
const message = judge([PASS, C("**Review:** BLOCKED", "MEMBER", { html_url: "https://example.invalid/comment-1" })]);
assert.match(message, /형식이 어긋난 판정/);
assert.match(message, /https:\/\/example\.invalid\/comment-1/);
assert.match(message, /푸는 법: .*새 댓글/);
assert.doesNotMatch(judge(after("**Review:** BLOCKED")), /undefined/);
console.log("ok - 거부 문구에 이유·댓글 링크·푸는 법이 있다");

// 3. 조합 비교. before 는 추가 탐지를 넣기 전의 판정 규칙이다(엄격 기록의 최신 판정과 짧은 SHA 거부).
function before(comments) {
  let latest = null;
  let shortBad = false;
  for (const { body } of comments) {
    const r = parseReviewRecord(body);
    if (r.HEAD === S) { latest = r; shortBad = false; }
    else if (r.HEAD?.length >= 7 && r.HEAD.length < 40 && S.startsWith(r.HEAD) && r.Review !== "MERGE_READY") shortBad = true;
  }
  return !shortBad && latest?.Review === "MERGE_READY" && Boolean(latest.Writer && latest.Reviewer) && latest.Writer.toLowerCase() !== latest.Reviewer.toLowerCase();
}
const formats = [
  (k, v) => `${k}: ${v}`, (k, v) => `**${k}:** ${v}`, (k, v) => `**${k}: ${v}**`, (k, v) => `- ${k}: ${v}`, (k, v) => `1. ${k}: ${v}`, (k, v) => `## ${k}: ${v}`,
  (k, v) => `${k}: \`${v}\``, (k, v) => `${k}： ${v}`, (k, v) => `${k} : ${v}`, (k, v) => `| ${k} | ${v} |`, (k, v) => `> ${k}: ${v}`,
];
const QUOTE = formats.length - 1;
const judgeKeys = ["Review", "review", "판정", "Verdict"];
const negatives = ["CHANGES_REQUIRED", "CHANGES REQUIRED", "changes-requested", "BLOCKED", "NOT_RUN", "SKIPPED", "병합 불가", "❌ BLOCKED", "CHANGES_REQUIRED | 이전 MERGE_READY"];
const neutrals = ["FAIL", "확인했습니다", ""];
const oldHeads = [O, O.slice(0, 8)];
const headValues = [S, S.toUpperCase(), SHORT, S.slice(0, 12), ...oldHeads, `${O} ${S}`, `${S} (재검수)`, "최신", "", null];
let total = 0;
const relaxed = new Set();
const failures = { missed: [], overblocked: [], stuck: [], alone: [] };
formats.forEach((f, fi) => {
  for (const key of [...judgeKeys, "검수 결과", null]) for (const value of key ? ["MERGE_READY", ...negatives, ...neutrals] : [""]) for (const head of headValues) for (const headFirst of [false, true]) for (const end of ["", tail]) {
    const lines = [key && f(key, value), head !== null && f("HEAD", head)].filter((x) => typeof x === "string");
    if (headFirst) lines.reverse();
    const c = C(lines.join("\n") + end);
    const [was, now] = [before([PASS, c]), passes([PASS, c])];
    total++;
    if (!was && now) relaxed.add(c.body);
    const old = oldHeads.includes(head);
    if (now && fi !== QUOTE && !old && judgeKeys.includes(key) && negatives.includes(value)) failures.missed.push(c.body);
    if (was && !now && (fi === QUOTE || old || neutrals.includes(value))) failures.overblocked.push(c.body);
    if (!passes([PASS, c, PASS])) failures.stuck.push(c.body);
    if (!before([c]) && passes([c])) failures.alone.push(c.body);
  }
});
assert.equal(total, 31944);
assert.deepEqual(failures, { missed: [], overblocked: [], stuck: [], alone: [] });
assert.deepEqual([...relaxed].sort(), [`HEAD: ${SHORT}`, `HEAD: ${S.slice(0, 12)}`]);
console.log(`ok - 조합 ${total}건: 부정 판정을 놓치지 않고, 무관·이전 HEAD 댓글을 새로 막지 않으며, 새 정상 기록으로 풀린다`);
console.log("ok - 거부에서 통과로 바뀐 것은 짧은 SHA 의 HEAD 한 줄뿐인 댓글이다");

// 4. 알려진 한계. 기대 동작이 아니므로 단언하지 않고 현재 결과만 알린다(나중에 거부로 바뀌어도 이 시험은 깨지지 않는다).
const LIMITS = {
  "기존 댓글을 나중에 고친 판정(작성 순서로만 본다)": [C(rec("CHANGES_REQUIRED"), "MEMBER", { created_at: "t1", updated_at: "t3" }), C(rec("MERGE_READY"), "MEMBER", { created_at: "t2", updated_at: "t2" })],
  "정해진 판정 어휘 밖의 표현": after("- Review: FAIL"),
};
for (const [name, comments] of Object.entries(LIMITS)) console.log(`known limit - ${name}: 현재 ${passes(comments) ? "통과" : "거부"}`);
