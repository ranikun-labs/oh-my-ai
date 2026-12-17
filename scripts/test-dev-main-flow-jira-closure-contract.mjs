// Structural source contract only; not a Native Runtime or Jira mutation test.
import assert from "node:assert/strict";
import fs from "node:fs";
const guards = [
  [
    "stopped/handoff",
    "| STOPPED / HANDOFF |",
    "exact resume condition"
  ],
  [
    "review pending",
    "| REVIEW_PENDING |",
    "independent review is next"
  ],
  [
    "delta pending",
    "| DELTA_REVIEW_PENDING |",
    "reviewed old HEAD and new HEAD"
  ],
  [
    "completed",
    "| COMPLETED |",
    "Original Acceptance Criteria and required acceptance proven"
  ],
  [
    "deduplicate",
    "do not repeat the same state and evidence"
  ],
  [
    "urgent update",
    "required checkpoints are not deferred"
  ],
  [
    "draft-only",
    "A comment draft is not publication, a Jira transition, or write approval."
  ],
  [
    "exact authority",
    "exact target, action (append comment), content approval"
  ],
  [
    "fresh check",
    "immediately before any approved write"
  ],
  [
    "no retry",
    "retry an ambiguous write"
  ],
  [
    "read-only",
    "must not publish it"
  ],
  [
    "separate Done",
    "Done is a separate approved transition",
    "exact transition authority"
  ],
  [
    "no new engine",
    "No new Skill, record engine, ledger, or automatic Jira write"
  ]
];
const syncGuards = [
  [
    "sync approval",
    "It never writes automatically"
  ],
  [
    "sync concurrency",
    "Immediately before a write"
  ],
  [
    "sync readback",
    "After a clear write response"
  ],
  [
    "sync no retry",
    "Do not retry a write"
  ]
];
// Row-level binding protects each situation's own trigger and required content.
const rowGuards = [
  [
    "STOPPED / HANDOFF",
    "Actual interruption or handoff, including a material blocker",
    "Completed scope and user effect; current PR/HEAD; verified tests and NOT_RUN; blocker, remaining work, responsible role, and exact resume condition."
  ],
  [
    "REVIEW_PENDING",
    "Implementation and required pre-review verification finished; independent review is next",
    "User effect and actual changed scope; PR/fixed HEAD; test/CI evidence; review scope, remaining gates and next action."
  ],
  [
    "DELTA_REVIEW_PENDING",
    "Required findings corrected and affected verification finished; independent delta review is next",
    "Findings and actual corrections; reviewed old HEAD and new HEAD; affected tests/CI; delta review scope and remaining gates."
  ],
  [
    "COMPLETED",
    "Original Acceptance Criteria and required acceptance proven, including verified target branch and merge SHA when merged Source is required",
    "User effect; PR and actual Merge SHA when applicable; verification and independent review; acceptance and Runtime/apply/deployment states; remaining separately owned work or none."
  ]
];
// Match complete safety clauses rather than an isolated keyword.
const safetyGuards = [
  [
    "publication deduplication",
    "flow",
    "Do not post a duplicate, replace existing comments, or retry an ambiguous write;"
  ],
  [
    "ambiguous write state",
    "flow",
    "retain the exact proposed text and report the resulting state as unknown if readback cannot establish it."
  ],
  [
    "comment readback",
    "flow",
    "Record only the approved delta, and verify the stored comment or transition separately."
  ],
  [
    "hook no authority",
    "flow",
    "A Hook or SessionEnd event grants no write authority."
  ],
  [
    "sync ambiguous write prohibition",
    "sync",
    "Do not retry a write when its response or acknowledgement is missing, timed out, or ambiguous."
  ],
  [
    "sync ambiguous result readback",
    "sync",
    "Perform a read-only check of the exact target and affected fields if possible; report `UNKNOWN` if the resulting state cannot be established."
  ],
  [
    "sync stored value verification",
    "sync",
    "Confirm that the stored values match the approved proposal and inspect the returned version or concurrency marker."
  ],
  [
    "sync unavailable readback",
    "sync",
    "If scoped readback is unavailable, do not claim the update succeeded."
  ]
];
function missingClosureContract(flow, sync) {
  const start = flow.indexOf("#### Jira closure comment draft (existing Primary only)");
  const end = flow.indexOf("### 4. Enter the existing F4 playbook", start);
  const body = start >= 0 && end > start ? flow.slice(start, end) : "";
  const failures = guards.filter(([, ...terms]) => terms.some(term => !body.includes(term))).map(([name]) => name);
  for (const [name, marker] of syncGuards) if (!sync.includes(marker)) failures.push(name);
  for (const [label, when, content] of rowGuards) {
    const rows = body.split(/\r?\n/).filter(line => line.startsWith("|")).map(line => line.split("|").slice(1, -1).map(cell => cell.trim())).filter(cells => cells[0] === label);
    if (rows.length !== 1 || rows[0].length !== 3 || rows[0][1] !== when || rows[0][2] !== content) failures.push("row " + label);
  }
  for (const [name, scope, clause] of safetyGuards) {
    if (!(scope === "flow" ? body : sync).includes(clause)) failures.push(name);
  }
  return failures;
}
function runContractChecks(flow, sync, assert) {
  assert(missingClosureContract(flow, sync).length === 0, "baseline source contract");
  for (const [name, marker] of guards) {
    assert(missingClosureContract(flow.replace(marker, ""), sync).includes(name), name);
  }
  for (const [name, marker] of syncGuards) {
    assert(missingClosureContract(flow, sync.replace(marker, "")).includes(name), name);
  }
  const mutations = [
    ["publication deduplication", "flow", "Do not post a duplicate, ", ""],
    ["publication deduplication", "flow", "Do not post a duplicate, replace existing comments, or retry an ambiguous write;", "Do not post a duplicate or replace existing comments; retry an ambiguous write;"],
    ["comment readback", "flow", "Record only the approved delta, and verify the stored comment or transition separately.", "Record only the approved delta."],
    ["hook no authority", "flow", "A Hook or SessionEnd event grants no write authority.", "A Hook or SessionEnd event grants write authority."],
    ["sync ambiguous write prohibition", "sync", "Do not retry a write when its response or acknowledgement is missing, timed out, or ambiguous.", "Do retry a write when its response or acknowledgement is missing, timed out, or ambiguous."],
    ["sync stored value verification", "sync", "Confirm that the stored values match the approved proposal and inspect the returned version or concurrency marker.", ""],
    ["sync unavailable readback", "sync", "If scoped readback is unavailable, do not claim the update succeeded.", "If scoped readback is unavailable, claim the update succeeded."],
  ];
  for (const [name, scope, marker, replacement] of mutations) {
    const original = scope === "flow" ? flow : sync;
    assert(original.includes(marker), "mutation target: " + name);
    const altered = original.replace(marker, replacement);
    assert(missingClosureContract(scope === "flow" ? altered : flow, scope === "sync" ? altered : sync).includes(name), name);
  }
  const reviewContent = rowGuards[1][2];
  const deltaContent = rowGuards[2][2];
  const swapped = flow.replace(reviewContent, "__REVIEW_CONTENT__").replace(deltaContent, reviewContent).replace("__REVIEW_CONTENT__", deltaContent);
  const swappedFailures = missingClosureContract(swapped, sync);
  assert(swappedFailures.includes("row REVIEW_PENDING") && swappedFailures.includes("row DELTA_REVIEW_PENDING"), "swapped REVIEW/DELTA content");
  return guards.length + syncGuards.length + mutations.length + 1;
}

const flow = fs.readFileSync(new URL("../skills/dev-main-flow/SKILL.md", import.meta.url), "utf8");
const sync = fs.readFileSync(new URL("../skills/work-record-sync/SKILL.md", import.meta.url), "utf8");
const count = runContractChecks(flow, sync, assert.ok);
console.log("passed: Jira closure draft source contract and " + count + " deletion/mutation regressions (structural only)");

// RPL-290 low-risk merge exception: the risk grade, ambiguity default and
// protected-workflow high-risk items must be stated in harness.md and dev-main-flow.
const harnessText = fs.readFileSync(new URL("../instructions/harness.md", import.meta.url), "utf8");
const rpl290Requirements = [
  ["harness reviewer-owned risk grade", harnessText, "위험 등급은 독립 Reviewer가 고정 HEAD 검수 결과에 명시한 것만 인정한다"],
  ["harness writer self-grade rejected", harnessText, "Writer·Main의 자기 판정은 인정하지 않는다"],
  ["harness ambiguous means Owner confirm", harnessText, "Owner 확인 대상 해당 여부가 애매하면 Owner 확인 대상으로 본다"],
  ["harness Owner-confirm list", harnessText, "운영 배포·운영 설정, PROD DB 마이그레이션(DEV는 사전 검사 통과 시 CD 자동 적용, 파괴적 변경은 승인 주석 필수), main 승격, 보호 규칙 파일, 실제 제품(서비스)의 보안·권한·인증, 비밀값(secret)"],
  ["harness internal changes are report-only", harnessText, "하네스 승인 경계 문구(instructions·skills·docs/contracts), 내부 데이터 안전 로직, 일반 테스트·계약 테스트, `owner_confirm_exceptions`에 등록된 advisory 훅 변경이어도 Owner에게 묻지 않고 병합 후 보고한다"],
  ["harness code-owned protection list is canonical", harnessText, "판정 정본은 코드(`scripts/lib/review-receipt.mjs`의 `isOwnerConfirmPath`)이고, 문장과 코드가 다르면 더 엄격한 쪽을 따른다"],
  ["harness self-protection explains approval boundary", harnessText, "하네스가 자기 승인 경계를 스스로 풀 수 있는 곳이라"],
  ["harness weakening required check stays Owner confirm", harnessText, "없애거나 약화하는 변경은 보호 규칙 파일처럼 Owner 확인 대상이다"],
  ["harness report-only MERGE_READY same-HEAD pinned rebase", harnessText, "독립 Reviewer의 고정 HEAD 판정이 MERGE_READY이고, 같은 HEAD에서 필수 체크가 모두 성공"],
  ["harness relay never approves merge", harnessText, "전달(세션 간 relay)로는 병합 승인을 만들 수 없다(RPL-296"],
  ["harness cites RPL-316", harnessText, "RPL-316"],
  ["harness required checks and rules wording", harnessText, "같은 HEAD에서 필수 체크가 모두 성공하고 저장소 규칙을 충족한다"],
  ["harness rebase merge separate condition", harnessText, "병합 방식이 rebase merge다"],
  ["harness API merge_method=rebase and sha", harnessText, "`merge_method=rebase`와 `sha=<검수 고정 HEAD 전체 SHA>`를 항상 함께 넘긴다"],
  ["harness omitted merge_method is merge commit", harnessText, "`merge_method`를 생략하면 GitHub 기본값인 merge commit이 생긴다"],
  ["dev-main-flow API merge_method=rebase and sha", flow, "always pass `merge_method=rebase` and `sha=<reviewed full HEAD SHA>`"],
  ["dev-main-flow omitted merge_method is merge commit", flow, "omitting `merge_method` makes GitHub create a merge commit"],
  ["harness dev-to-main promotion uses merge_method=merge", harnessText, "dev → main 승격은 `merge_method=merge`(merge commit)로 하며"],
  ["dev-main-flow dev-to-main promotion excluded from rebase exception", flow, "A dev-to-main promotion is not covered by this exception: it uses `merge_method=merge` (merge commit)"],
  ["dev-main-flow reviewer-owned risk grade", flow, "independent Reviewer's fixed-HEAD verdict"],
  ["dev-main-flow ambiguous means Owner confirm", flow, "ambiguous Owner-confirm items are Owner-confirm"],
  ["dev-main-flow Owner-confirm list", flow, "production deployment or production configuration, PROD DB migration (DEV is auto-applied by CD after pre-checks; destructive changes require an approval annotation), main promotion, protected rule files, security/permission/authentication of a real product (service), and secrets"],
  ["dev-main-flow weakening required check stays Owner confirm", flow, "removes or weakens a required check or the protected-rule gate"],
  ["dev-main-flow report-only pinned rebase", flow, "MERGE_READY on that HEAD; required checks and repository rules passing on the same HEAD; rebase merge pinned to the reviewed SHA"],
  ["dev-main-flow relay never approves merge", flow, "Relay between sessions never creates merge approval (RPL-296)"],
];
for (const [name, text, needle] of rpl290Requirements) {
  assert.ok(text.includes(needle), `RPL-290 missing: ${name}: ${needle}`);
}
console.log("passed: RPL-290 low-risk merge exception wording (" + rpl290Requirements.length + " assertions)");

// RPL-540: the English Core skill copies must state the same Owner-confirm scope as harness.md.
// The narrow wording below previously said harness guard/hook changes are report-only; that contradicts
// the code-owned list (owner_confirm_paths, trust roots). Keep the negative checks so it cannot come back.
const adaptiveSkill = fs.readFileSync(new URL("../skills/adaptive-goal-closure/SKILL.md", import.meta.url), "utf8");
const scopeRequirements = [
  ["adaptive-goal-closure report-only scope lists approval-boundary wording", adaptiveSkill, "Approval-boundary wording in instructions, skills and docs/contracts"],
  ["adaptive-goal-closure advisory exception is registered-only", adaptiveSkill, "advisory hooks listed in `owner_confirm_exceptions`"],
  ["adaptive-goal-closure trust roots stay Owner-confirm", adaptiveSkill, "trust roots (hooks/**, scripts/ci/**, owner_confirm_paths) are Owner-confirm"],
  ["dev-main-flow not-Owner-confirm scope lists approval-boundary wording", flow, "Approval-boundary wording in instructions, skills and docs/contracts"],
  ["dev-main-flow advisory exception is registered-only", flow, "advisory hooks listed in `owner_confirm_exceptions`"],
  ["dev-main-flow trust roots stay Owner-confirm", flow, "trust roots (hooks/**, scripts/ci/**, owner_confirm_paths) are Owner-confirm"],
];
const scopeForbidden = [
  ["adaptive-goal-closure narrow wording (guard/hook report-only)", adaptiveSkill, "Harness guard/hook, approval-boundary wording, internal data-safety, and CI-test/contract-test changes are merged without asking"],
  ["dev-main-flow narrow wording (guard/hook not Owner-confirm)", flow, "Harness guard/hook changes, harness approval-boundary wording, internal data-safety logic, and CI-test or contract-test changes are not Owner-confirm by themselves"],
];
for (const [name, text, needle] of scopeRequirements) {
  assert.ok(text.includes(needle), `RPL-540 scope missing: ${name}: ${needle}`);
}
for (const [name, text, needle] of scopeForbidden) {
  assert.ok(!text.includes(needle), `RPL-540 scope narrowed again: ${name}: ${needle}`);
}
console.log("passed: RPL-540 English skill copies Owner-confirm scope (" + (scopeRequirements.length + scopeForbidden.length) + " assertions)");

// RPL-366 review request: the prompt must carry the Writer id and Reviewer id,
// must tell the reviewer to record the verdict, and must not forbid that record.
const agentReviewSkill = fs.readFileSync(new URL("../skills/agent-review/SKILL.md", import.meta.url), "utf8");
const reviewTemplate = fs.readFileSync(new URL("../skills/agent-review/references/review-prompt-template.md", import.meta.url), "utf8");
const rpl366Requirements = [
  ["template reviewer id placeholder", reviewTemplate, "{REVIEWER_ID}"],
  ["template writer id placeholder", reviewTemplate, "{WRITER_ID}"],
  ["template record contract", reviewTemplate, "검수 결과를 계약대로 record 한다"],
  ["template read-only is not a receipt ban", reviewTemplate, "검수 증거(영수증) 기록까지 금지하지 않는다"],
  ["template record uses the supplied ids", reviewTemplate, "`--writer-id`에는 위 Writer id를 그대로 쓴다"],
  ["dev-main-flow points to agent-review template", flow, "skills/agent-review/references/review-prompt-template.md"],
  ["dev-main-flow requires writer and reviewer ids", flow, "Writer id and Reviewer id are required"],
  ["dev-main-flow read-only is not a receipt ban", flow, "does not forbid recording the review receipt"],
  ["agent-review writer id supply rule", agentReviewSkill, "Main이 이미 아는 실제 실행 식별자"],
  ["agent-review reviewer nonce issued by command", agentReviewSkill, "node scripts/review-receipt.mjs nonce --repo <o/r> --pr <n> --sha <HEAD 전체 SHA> --round <n>"],
  ["agent-review reviewer nonce format (hex16)", agentReviewSkill, "rv-<pr>-<head12>-r<round>-<hex16>"],
  ["agent-review nonce is not identity proof", agentReviewSkill, "nonce는 신원 증명이 아니다"],
  ["agent-review binding is implemented (RPL-401)", agentReviewSkill, "결합(binding)은 구현됐다(RPL-401, #508)"],
  ["agent-review codex runner-result requirement", agentReviewSkill, "`--codex-runner-result <json>`"],
  ["agent-review 8a nonce match check", agentReviewSkill, "영수증 reviewer_id가 요청 때 준 nonce와 같은지"],
  ["agent-review 8a nonce reuse check", agentReviewSkill, "같은 nonce를 재사용하지 않았는지"],
  ["dev-main-flow internal-scope request wording", flow, "Build every internal (Claude subagent) independent review request only through"],
  ["dev-main-flow codex/external paths stay separate", flow, "Codex and external reviews are outside that Claude-subagent procedure"],
  ["dev-main-flow codex record points to agent-review section 8", flow, "`--codex-runner-result` requirement in `skills/agent-review/SKILL.md` section 8"],
  ["dev-main-flow external points to agent-review section 8b", flow, "external reviews follow `skills/agent-review/SKILL.md` section 8b"],
  ["dev-main-flow codex/external requests carry writer id and full HEAD", flow, "Codex and external review requests also include the Writer id and the full fixed HEAD SHA"],
  ["dev-main-flow codex reviewer id source (runner binding, no bind)", flow, "passes the same value as `reviewBinding.reviewerId` in the runner request and as `--reviewer-id` to `record`"],
  ["dev-main-flow external uses external-reviewer label, not reviewer-id", flow, "Pass `--external-reviewer <label>` instead; `--reviewer-id` is rejected"],
  ["dev-main-flow record stores codex receipt without runner binding (gate rejects)", flow, "`record` stores a Codex receipt even without `--codex-runner-result`"],
  ["dev-main-flow codex nonce check evidence is agentBindingProblem", flow, "The nonce format is checked by `agentBindingProblem`"],
  ["template PR placeholder owner/repo#number (bind needle)", reviewTemplate, "`owner/repo#번호`"],
];
// RPL-401 M-3: PR 형식 예시는 R1 과 Delta 두 블록 모두에 있어야 한다(includes 1회로는 한 블록만 있어도 통과하므로 출현 횟수로 확인).
const prExampleLine = "- PR: {PR} (형식 `owner/repo#번호`, 예: `ranikun-labs/oh-my-ai#512`)";
const prExampleCount = reviewTemplate.split(prExampleLine).length - 1;
assert.ok(prExampleCount >= 2, `RPL-401 template PR example must appear in both R1 and Delta blocks (found ${prExampleCount})`);
// RPL-401 후속: 실재하지 않는 모호한 경로 문구(괄호 안 "Codex review path")가 다시 들어오지 않게 막는다.
assert.ok(!flow.includes("Each follows its own existing path"), "vague Codex/external path wording must not return");
for (const [name, text, needle] of rpl366Requirements) {
  assert.ok(text.includes(needle), `RPL-366 missing: ${name}: ${needle}`);
}
// RPL-401 follow-up: the pre-#508 "binding is a later implementation" wording and the
// over-broad "every independent review request" scope must not come back.
const staleReviewPhrases = [
  ["agent-review binding still listed as follow-up", agentReviewSkill, "결합(binding) 검증은 후속 구현 대상이다"],
  ["agent-review random nonce instruction", agentReviewSkill, "<무작위>"],
  ["dev-main-flow over-broad review scope", flow, "Build every independent review request only through"],
];
for (const [name, text, needle] of staleReviewPhrases) {
  assert.ok(!text.includes(needle), `RPL-401 stale wording present: ${name}: ${needle}`);
}
const forbiddenReceiptBans = ["영수증은 기록하지 않", "검수자의 영수증 기록", "기록 금지", "기록하지 않는다"];
for (const phrase of forbiddenReceiptBans) {
  assert.ok(!reviewTemplate.includes(phrase), `RPL-366 template must not forbid receipt recording: ${phrase}`);
  assert.ok(!flow.includes(phrase), `RPL-366 dev-main-flow must not forbid receipt recording: ${phrase}`);
}
console.log("passed: RPL-366 review request id and receipt-record wording (" + (rpl366Requirements.length + forbiddenReceiptBans.length * 2) + " assertions)");
