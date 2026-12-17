// RPL-401 테스트 전용 공용 헬퍼: Claude 검수 영수증에 맞는 검수 실행 transcript 를 임시 projects 루트에 만들고,
// 실제 bind 함수(bindClaudeReviewer)로 원장을 쓴다. 테스트 우회 플래그가 아니다. 가드는 평소와 같이 검사한다.
// 픽스처 projects 루트는 receipt root 아래 _fixture-claude 다. 테스트 env 에 CLAUDE_CONFIG_DIR 로 이 경로를 넣는다.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { bindClaudeReviewer, makeReviewerNonce, nonceDigest, parseReviewerNonce } from "./review-receipt-agent-binding.mjs";
import { writeReviewReceipt } from "./review-receipt.mjs";

export function fixtureClaudeConfigDir(root) {
  return path.join(root, "_fixture-claude");
}

// reviewer_id 가 이 영수증의 PR·HEAD·round 에 맞는 nonce 가 아니면 맞는 nonce 로 바꾼다(테스트 데이터의 식별자만 바뀐다).
function nonceFor(receipt) {
  const parsed = parseReviewerNonce(receipt.reviewer_id);
  if (parsed && parsed.pr === receipt.pr && parsed.sha12 === String(receipt.head_sha).slice(0, 12) && parsed.round === receipt.round) return receipt;
  return { ...receipt, reviewer_id: makeReviewerNonce({ pr: receipt.pr, sha: receipt.head_sha, round: receipt.round }) };
}

// 영수증 1건을 쓰고, 그 영수증(reviewer_id = nonce)에 맞는 검수 실행 transcript 와 원장을 만든다.
// external·codex 영수증은 결합 대상이 아니므로 기존처럼 그대로 쓴다.
export function writeBoundReceipt(input, { root }) {
  // 검수자 없음 또는 검수자 = 작성자 픽스처는 결합 대상이 아니다. checkReceipt 가 먼저 거부하는지 시험하려는 값이므로 그대로 쓴다.
  if (typeof input.reviewer_id !== "string" || input.reviewer_id === input.writer_id) {
    writeReviewReceipt(input, { root });
    return;
  }
  const bound = (input.reviewer_provider ?? "claude") === "claude" ? nonceFor(input) : input;
  writeReviewReceipt(bound, { root });
  if ((bound.reviewer_provider ?? "claude") !== "claude") return;
  const agentId = writeAgentTranscripts(bound, { root });
  bindClaudeReviewer({ root, projectsRoot: path.join(fixtureClaudeConfigDir(root), "projects"), repo: bound.repo, pr: bound.pr, sha: bound.head_sha, nonce: bound.reviewer_id, agentId, receipt: bound });
}

// 영수증에 맞는 검수 실행 transcript(검수자·기록 실행·부모 Agent 호출)를 만들고 agentId 를 돌려준다. 원장은 쓰지 않는다.
export function writeAgentTranscripts(bound, { root }) {
  const projectsRoot = path.join(fixtureClaudeConfigDir(root), "projects");
  const nonce = bound.reviewer_id;
  const digest = nonceDigest(nonce);
  const agentId = `a${createHash("sha256").update(`agent:${digest}`).digest("hex").slice(0, 16)}`;
  const session = `fx-${digest.slice(0, 20)}`;
  const slug = "-fixture-home";
  const toolUseId = `toolu_${digest.slice(0, 24)}`;
  const recordId = `toolu_rec_${digest.slice(0, 20)}`;
  const prompt = `검수 대상: ${bound.repo}#${bound.pr}\nHEAD ${bound.head_sha}\nWriter ${bound.writer_id}\nnonce ${nonce}`;
  const f = bound.findings ?? { blocker: 0, major: 0, minor: 0 };
  const command = [
    "node scripts/review-receipt.mjs record",
    `--repo ${bound.repo}`, `--pr ${bound.pr}`, `--sha ${bound.head_sha}`,
    `--verdict ${bound.verdict}`, `--grade ${bound.grade}`, `--round ${bound.round}`,
    `--blocker ${f.blocker}`, `--major ${f.major}`, `--minor ${f.minor}`,
    `--writer-id ${bound.writer_id}`, `--reviewer-id ${nonce}`,
  ].join(" ");
  const subDir = path.join(projectsRoot, slug, session, "subagents");
  fs.mkdirSync(subDir, { recursive: true });
  const base = { agentId, sessionId: session, isSidechain: true };
  const lines = [
    { ...base, type: "user", message: { role: "user", content: prompt } },
    { ...base, type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: recordId, name: "Bash", input: { command } }] } },
    { ...base, type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: recordId, is_error: false, content: `기록 완료: ${bound.repo}/pr-${bound.pr}.json` }] } },
  ];
  fs.writeFileSync(path.join(subDir, `agent-${agentId}.jsonl`), `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`);
  fs.writeFileSync(path.join(subDir, `agent-${agentId}.meta.json`), JSON.stringify({ agentType: "independent-reviewer", toolUseId }));
  const parentDir = path.join(projectsRoot, slug);
  const parentLines = [
    { sessionId: session, type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: toolUseId, name: "Agent", input: { subagent_type: "independent-reviewer", prompt } }] } },
    { sessionId: session, type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: toolUseId, content: "done" }] }, toolUseResult: { agentId } },
  ];
  fs.writeFileSync(path.join(parentDir, `${session}.jsonl`), `${parentLines.map((l) => JSON.stringify(l)).join("\n")}\n`);
  return agentId;
}
