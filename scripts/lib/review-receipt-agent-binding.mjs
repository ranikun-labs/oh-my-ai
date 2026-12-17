// RPL-401: Claude 독립 검수 영수증의 reviewer nonce 를 실제 검수 서브에이전트 agentId 에 결합한다.
//
// 흐름
//   1) Main 이 요청별 nonce 를 발급하고 독립 검수 Agent 에 준다(claude-binding 의 makeReviewerNonce).
//   2) Reviewer 가 record 를 1회 실행해 영수증(reviewer_id = nonce)을 남긴다.
//   3) Main 이 Agent 결과로 받은 agentId 로 bind 를 실행한다. bind 는 부모 세션 transcript 에서
//      Agent 호출(nonce 포함)과 결과 agentId 가 같은지 1회 대조하고, 원장(_claude-bindings)에 생성 전용(wx)으로 쓴다.
//   4) 병합 가드(verifyReviewReceipt)는 원장·검수자 meta·검수자 transcript 를 매번 다시 대조한다.
//
// 한계(실수 방지 수준, 서명·인증이 아니다): 모든 증거는 같은 사용자 권한의 로컬 파일이다.
// 같은 권한의 주체가 transcript·원장을 직접 만들면 통과할 수 있다. 이 가드는 다른 PR·HEAD·검수자 결과의
// 실수 재사용과 검수 누락을 막는 장치이며, 위조 방지 장치가 아니다. 강제는 서버 측 필수 체크가 맡는다.
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const NONCE_RE = /^rv-(\d+)-([0-9a-f]{12})-r(\d+)-([a-z0-9]{6,32})$/;
const AGENT_ID_RE = /^a[0-9a-f]{16}$/;
const PROJECT_DIR_RE = /^[^/\\]+\/[^/\\]+$/;
const MAX_TRANSCRIPT_BYTES = 32 * 1024 * 1024;
const RECORD_OK_TEXT = "기록 완료:";

export class BindError extends Error {}

export function claudeProjectsRoot(env = process.env) {
  const cfg = env.CLAUDE_CONFIG_DIR && env.CLAUDE_CONFIG_DIR !== "" ? env.CLAUDE_CONFIG_DIR : path.join(env.HOME ?? os.homedir(), ".claude");
  return path.join(cfg, "projects");
}

export function bindingRoot(receiptRootDir) {
  return path.join(receiptRootDir, "_claude-bindings");
}

export function nonceDigest(nonce) {
  return createHash("sha256").update(nonce).digest("hex");
}

// 영수증 전체 내용의 해시. 기록 뒤 영수증이 바뀌면(변조) 결합 기록과 어긋난다.
export function receiptDigest(receipt) {
  return createHash("sha256").update(JSON.stringify(receipt)).digest("hex");
}

export function parseReviewerNonce(nonce) {
  if (typeof nonce !== "string") return null;
  const m = NONCE_RE.exec(nonce);
  return m ? { pr: Number(m[1]), sha12: m[2], round: Number(m[3]) } : null;
}

// 요청별 고유 nonce. 쓰기 없이 값만 돌려준다(기록은 bind 가 한다).
export function makeReviewerNonce({ pr, sha, round }) {
  return `rv-${pr}-${sha.slice(0, 12)}-r${round}-${randomBytes(8).toString("hex")}`;
}

// 파일이 projects 루트 아래의 일반 파일인지 본다(심볼릭 링크·루트 밖·과대 파일은 null).
function safeTranscript(projectsRoot, file) {
  let rootReal;
  let real;
  try {
    rootReal = fs.realpathSync(projectsRoot);
    real = fs.realpathSync(file);
  } catch {
    return null;
  }
  if (!real.startsWith(rootReal + path.sep)) return null;
  const st = fs.lstatSync(file);
  if (!st.isFile() || st.isSymbolicLink() || st.size > MAX_TRANSCRIPT_BYTES) return null;
  return file;
}

function readJsonFile(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function readJsonLines(file) {
  const text = fs.readFileSync(file, "utf8");
  const out = [];
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    try {
      out.push(JSON.parse(line));
    } catch {
      return null;
    }
  }
  return out;
}

// agentId 로 서브에이전트 transcript 를 찾는다. 같은 agentId 가 여러 곳에 있으면 호출자가 거부한다.
export function findSubagentFiles(projectsRoot, agentId) {
  let slugs;
  try {
    slugs = fs.readdirSync(projectsRoot);
  } catch {
    return [];
  }
  const hits = [];
  for (const slug of slugs) {
    let sessions;
    try {
      sessions = fs.readdirSync(path.join(projectsRoot, slug));
    } catch {
      continue;
    }
    for (const session of sessions) {
      const file = path.join(projectsRoot, slug, session, "subagents", `agent-${agentId}.jsonl`);
      if (!fs.existsSync(file)) continue;
      hits.push({ projectDir: `${slug}/${session}`, session });
    }
  }
  return hits;
}

function userPromptText(line) {
  if (line?.type !== "user" || line.isMeta) return null;
  const c = line.message?.content;
  if (typeof c === "string") return c;
  if (Array.isArray(c)) {
    const texts = c.filter((b) => b?.type === "text" && typeof b.text === "string").map((b) => b.text);
    return texts.length > 0 ? texts.join("\n") : null;
  }
  return null;
}

// 검수자 실행 증거를 검사한다. 통과하면 null, 아니면 사람이 읽을 사유를 돌려준다.
// 검사: meta 의 agentType, transcript 의 agentId·sessionId 일관성, 첫 프롬프트(nonce·대상·SHA·Writer),
// record 실행 증거(정확히 1회, 인자가 영수증과 같음, 결과 성공).
export function subagentProblem({ projectsRoot, projectDir, agentId, nonce, repo, pr, sha, writerId, receipt }) {
  if (!AGENT_ID_RE.test(agentId)) return "검수 실행 ID 형식이 맞지 않습니다";
  if (typeof projectDir !== "string" || !PROJECT_DIR_RE.test(projectDir) || projectDir.includes("..")) return "검수 실행 위치 형식이 맞지 않습니다";
  const session = projectDir.split("/")[1];
  const base = path.join(projectsRoot, projectDir, "subagents", `agent-${agentId}`);
  const metaFile = safeTranscript(projectsRoot, `${base}.meta.json`);
  const jsonlFile = safeTranscript(projectsRoot, `${base}.jsonl`);
  if (!metaFile || !jsonlFile) return "검수 실행 transcript 가 없거나 일반 파일이 아닙니다";
  const meta = readJsonFile(metaFile);
  if (!meta || meta.agentType !== "independent-reviewer") return "결합하려는 실행이 독립 검수자(independent-reviewer)가 아닙니다";
  const lines = readJsonLines(jsonlFile);
  if (!lines || lines.length === 0) return "검수 실행 transcript 를 읽지 못했습니다";
  if (!lines.every((l) => l && l.agentId === agentId && (l.sessionId === undefined || l.sessionId === session))) {
    return "검수 실행 transcript 의 agentId·sessionId 가 결합 대상과 다릅니다";
  }
  const prompt = lines.find((l) => userPromptText(l) !== null);
  const promptText = prompt ? userPromptText(prompt) : "";
  const needles = [nonce, `${repo}#${pr}`, sha, writerId];
  if (typeof writerId !== "string" || writerId === "" || !needles.every((n) => promptText.includes(n))) {
    return "검수 지시문에 nonce·대상 PR·HEAD·Writer 가 없습니다";
  }
  // record 실행 증거
  const recordCalls = [];
  for (const l of lines) {
    const c = l.message?.content;
    if (!Array.isArray(c)) continue;
    for (const b of c) {
      if (b?.type === "tool_use" && b.name === "Bash" && typeof b.input?.command === "string" && /review-receipt\.mjs\s+record(\s|$)/.test(b.input.command)) {
        recordCalls.push(b);
      }
    }
  }
  if (recordCalls.length !== 1) return `검수 실행의 record 호출이 ${recordCalls.length}회입니다(정확히 1회여야 합니다)`;
  const tokens = recordCalls[0].input.command.split(/\s+/);
  const value = (flag) => {
    const i = tokens.indexOf(flag);
    return i >= 0 ? tokens[i + 1] : undefined;
  };
  const expected = {
    "--reviewer-id": nonce,
    "--repo": repo,
    "--pr": String(pr),
    "--sha": sha,
    "--verdict": receipt.verdict,
    "--grade": receipt.grade,
    "--round": String(receipt.round),
    "--blocker": String(receipt.findings?.blocker),
    "--major": String(receipt.findings?.major),
    "--minor": String(receipt.findings?.minor),
    "--writer-id": writerId,
  };
  for (const [flag, want] of Object.entries(expected)) {
    if (value(flag) !== want) return `record 인자 ${flag} 가 영수증과 다릅니다`;
  }
  const resultLine = lines.find((l) => Array.isArray(l.message?.content) && l.message.content.some((b) => b?.type === "tool_result" && b.tool_use_id === recordCalls[0].id));
  const result = resultLine ? resultLine.message.content.find((b) => b?.type === "tool_result" && b.tool_use_id === recordCalls[0].id) : null;
  const resultText = typeof result?.content === "string" ? result.content : Array.isArray(result?.content) ? result.content.map((b) => b?.text ?? "").join("\n") : "";
  if (!result || result.is_error === true || !resultText.includes(RECORD_OK_TEXT)) return "record 실행 결과가 성공이 아닙니다";
  return null;
}

// bind 전용: 부모 세션 transcript 에서 nonce 를 담은 독립 검수 Agent 호출과 결과 agentId 가 같은지 본다.
// 186MB 규모 파일을 한 번에 읽는다(스트리밍 아님). bind 한 번에만 쓰므로 가드 경로에는 넣지 않는다.
export function parentAgentProblem({ projectsRoot, projectDir, toolUseId, agentId, nonce }) {
  const parent = safeTranscript(projectsRoot, path.join(projectsRoot, `${projectDir}.jsonl`));
  if (!parent) return "부모 세션 transcript 가 없습니다(결합 확인 불가, fail-closed)";
  let callOk = false;
  let resultAgentId;
  for (const raw of fs.readFileSync(parent, "utf8").split("\n")) {
    if (!raw.includes(toolUseId)) continue;
    let l;
    try {
      l = JSON.parse(raw);
    } catch {
      continue;
    }
    const c = l.message?.content;
    if (!Array.isArray(c)) continue;
    for (const b of c) {
      if (b?.type === "tool_use" && b.id === toolUseId && b.name === "Agent" && b.input?.subagent_type === "independent-reviewer" && String(b.input.prompt ?? "").includes(nonce)) callOk = true;
      if (b?.type === "tool_result" && b.tool_use_id === toolUseId) resultAgentId = l.toolUseResult?.agentId;
    }
  }
  if (!callOk) return "부모 세션에 이 nonce 를 담은 독립 검수 Agent 호출이 없습니다";
  if (resultAgentId !== agentId) return `부모 세션의 Agent 결과 agentId(${resultAgentId ?? "없음"})가 결합 대상과 다릅니다`;
  return null;
}

function writeOnce(file, value) {
  const text = `${JSON.stringify(value, null, 2)}\n`;
  try {
    fs.writeFileSync(file, text, { flag: "wx", mode: 0o600 });
  } catch (e) {
    if (e.code !== "EEXIST") throw e;
    let prev = null;
    try {
      prev = fs.readFileSync(file, "utf8");
    } catch {
      prev = null;
    }
    if (prev === text) return;
    throw new BindError("이미 다른 내용으로 결합된 nonce 또는 agentId 입니다(재사용 거부)");
  }
}

// bind: 영수증 1건을 검수 실행 1건에 묶는 원장을 쓴다. 실패하면 BindingError 를 던진다(원장 미기록).
export function bindClaudeReviewer({ root, projectsRoot, repo, pr, sha, nonce, agentId, receipt }) {
  const parsed = parseReviewerNonce(nonce);
  if (!parsed) throw new BindError("nonce 형식이 맞지 않습니다");
  if (parsed.pr !== pr || parsed.sha12 !== sha.slice(0, 12) || parsed.round !== receipt.round) throw new BindError("nonce 가 PR·HEAD·round 와 맞지 않습니다");
  if (!receipt || receipt.reviewer_id !== nonce || receipt.repo !== repo || receipt.pr !== pr || receipt.head_sha !== sha) {
    throw new BindError("nonce 에 해당하는 영수증이 없습니다(record 를 먼저 실행하세요)");
  }
  const hits = findSubagentFiles(projectsRoot, agentId);
  if (hits.length !== 1) throw new BindError(`검수 실행 transcript 를 ${hits.length}건 찾았습니다(정확히 1건이어야 합니다)`);
  const projectDir = hits[0].projectDir;
  const meta = readJsonFile(path.join(projectsRoot, projectDir, "subagents", `agent-${agentId}.meta.json`));
  const toolUseId = meta?.toolUseId;
  if (typeof toolUseId !== "string" || toolUseId === "") throw new BindError("검수 실행 meta 에 toolUseId 가 없습니다");
  const sub = subagentProblem({ projectsRoot, projectDir, agentId, nonce, repo, pr, sha, writerId: receipt.writer_id, receipt });
  if (sub) throw new BindError(sub);
  const parent = parentAgentProblem({ projectsRoot, projectDir, toolUseId, agentId, nonce });
  if (parent) throw new BindError(parent);
  if (agentId === receipt.writer_id) throw new BindError("Writer 와 Reviewer 가 같은 실행입니다");
  const dir = bindingRoot(root);
  fs.mkdirSync(path.join(dir, "agents"), { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.join(dir, "nonces"), { recursive: true, mode: 0o700 });
  const digest = nonceDigest(nonce);
  // 순서: agent 를 먼저, nonce 를 나중에 쓴다. 중간에 실패하면 agent 만 남고 nonce 가 없어 재사용이 막힌다(fail-closed).
  writeOnce(path.join(dir, "agents", `${agentId}.json`), { agent_id: agentId, nonce_sha256: digest });
  writeOnce(path.join(dir, "nonces", `${digest}.json`), {
    nonce_sha256: digest,
    reviewer_id: nonce,
    repo,
    pr,
    head_sha: sha,
    round: receipt.round,
    writer_id: receipt.writer_id,
    agent_id: agentId,
    project_dir: projectDir,
    parent_tool_use_id: toolUseId,
    receipt_sha256: receiptDigest(receipt),
  });
  return { agentId, projectDir, parentToolUseId: toolUseId };
}

// 가드 검사: 영수증 1건(full 또는 delta 의 기준 full)이 검수 실행에 결합되어 있는지 확인한다.
// 통과하면 null, 실패하면 사유 문자열(결합 없음·불일치·재대조 실패 모두 거부)을 돌려준다.
export function agentBindingProblem(receipt, { root, projectsRoot }) {
  const nonce = receipt.reviewer_id;
  if (!parseReviewerNonce(nonce)) return "reviewer_id 가 결합 형식이 아닙니다(결합 없음)";
  const digest = nonceDigest(nonce);
  const dir = bindingRoot(root);
  const rec = readJsonFile(path.join(dir, "nonces", `${digest}.json`));
  if (!rec) return "결합 기록이 없습니다(bind 가 필요합니다)";
  if (rec.nonce_sha256 !== digest || rec.reviewer_id !== nonce || rec.repo !== receipt.repo || rec.pr !== receipt.pr || rec.head_sha !== receipt.head_sha || rec.round !== receipt.round) {
    return "결합 기록이 영수증의 PR·HEAD·round 와 맞지 않습니다";
  }
  if (rec.writer_id !== receipt.writer_id) return "결합 기록의 Writer 가 영수증과 다릅니다";
  if (rec.receipt_sha256 !== receiptDigest(receipt)) return "영수증 내용이 결합 시점과 다릅니다(변경됨)";
  const agent = readJsonFile(path.join(dir, "agents", `${rec.agent_id}.json`));
  if (!agent || agent.agent_id !== rec.agent_id || agent.nonce_sha256 !== digest) return "검수 실행 ID 결합 기록이 맞지 않습니다(재사용 또는 손상)";
  if (rec.agent_id === receipt.writer_id) return "Writer 와 Reviewer 가 같은 실행입니다";
  const sub = subagentProblem({ projectsRoot, projectDir: rec.project_dir, agentId: rec.agent_id, nonce, repo: receipt.repo, pr: receipt.pr, sha: receipt.head_sha, writerId: receipt.writer_id, receipt });
  return sub;
}
