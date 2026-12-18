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
import { StringDecoder } from "node:string_decoder";

// nonce 형식은 makeReviewerNonce(CLI nonce 발급)가 만드는 형식과 같아야 한다: rv-<pr>-<sha12>-r<round>-<hex16>.
const NONCE_RE = /^rv-(\d+)-([0-9a-f]{12})-r(\d+)-([0-9a-f]{16})$/;
const AGENT_ID_RE = /^a[0-9a-f]{16}$/;
const PROJECT_DIR_RE = /^[^/\\]+\/[^/\\]+$/;
// 검수 실행 transcript(검수자 jsonl·meta)는 한 번에 읽는다. 실측 381KB 였으므로 256MB 상한이면 충분한 여유다.
const MAX_SUBAGENT_BYTES = 256 * 1024 * 1024;
// 부모 세션 transcript 는 bind 에서만 읽고 줄 단위 스트리밍으로 처리한다(실측 189MB). 메모리는 청크 크기로 고정된다.
export const MAX_PARENT_BYTES_DEFAULT = 4 * 1024 * 1024 * 1024;
const STREAM_CHUNK_BYTES = 1024 * 1024;
// record 뒤에 허용하는 후행 명령 하나(RPL-556 4차). 그 밖의 꼬리는 record 결과를 알 수 없으므로 거부한다.
const RECORD_TAIL_ALLOWED = /^;\s*echo\s+"?exit=\$\?"?\s*$/;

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
function safeTranscript(projectsRoot, file, maxBytes = MAX_SUBAGENT_BYTES) {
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
  if (!st.isFile() || st.isSymbolicLink() || st.size > maxBytes) return null;
  return file;
}

// 파일을 청크로 읽으며 줄마다 콜백을 부른다(전체를 메모리에 올리지 않는다). 콜백이 false 를 주면 멈춘다.
function forEachLineSync(file, onLine) {
  const fd = fs.openSync(file, "r");
  const buf = Buffer.alloc(STREAM_CHUNK_BYTES);
  // StringDecoder 는 청크 경계에 걸친 다중 바이트 문자(한글 등)를 깨뜨리지 않는다.
  const decoder = new StringDecoder("utf8");
  let carry = "";
  try {
    for (;;) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (n === 0) break;
      const parts = (carry + decoder.write(buf.subarray(0, n))).split("\n");
      carry = parts.pop();
      for (const line of parts) {
        if (onLine(line) === false) return;
      }
    }
    carry += decoder.end();
    if (carry !== "") onLine(carry);
  } finally {
    fs.closeSync(fd);
  }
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

// 따옴표 밖의 셸 구분자(; & | ( ) ` < > 줄바꿈)에서 record 명령을 머리(인자)와 꼬리(후행 명령)로 나눈다(RPL-556).
// 이전에는 "--writer-id w1; echo" 의 값이 "w1;" 로 읽혀 영수증과 달라졌다. 따옴표 안의 구분자는 나누지 않는다.
function splitRecordCommand(command) {
  let quote = null;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
      continue;
    }
    if (ch === "\\") {
      i++;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (";&|()`<>\n\r".includes(ch)) return { head: command.slice(0, i), tail: command.slice(i) };
  }
  return { head: command, tail: "" };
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
  // record 호출 판별: 토큰 순서 "node" · "…review-receipt.mjs" · "record" 가 연속으로 있어야 한다.
  // 셸 구분자(; & | ( ) ` < > 줄바꿈)는 공백으로 보고 센다. 구분자 뒤에 숨긴 두 번째 기록도 세야 "정확히 1회" 규칙이 지켜진다.
  // grep 같은 다른 명령에 문자열만 들어간 경우는 세지 않는다.
  const countRecordInvocations = (command) => {
    const tk = command.replace(/[;&|()`<>\n\r]/g, " ").split(/\s+/);
    return tk.filter((t, i) => t === "node" && tk[i + 1] !== undefined && /(^|\/)review-receipt\.mjs$/.test(tk[i + 1]) && tk[i + 2] === "record").length;
  };
  const recordCalls = [];
  for (const l of lines) {
    const c = l.message?.content;
    if (!Array.isArray(c)) continue;
    for (const b of c) {
      if (b?.type === "tool_use" && b.name === "Bash" && typeof b.input?.command === "string" && countRecordInvocations(b.input.command) > 0) {
        recordCalls.push(b);
      }
    }
  }
  if (recordCalls.length !== 1) return `검수 실행의 record 호출이 ${recordCalls.length}회입니다(정확히 1회여야 합니다)`;
  const recordCommand = recordCalls[0].input.command;
  const invocations = countRecordInvocations(recordCommand);
  if (invocations !== 1) return `검수 실행의 한 명령 안에 record 가 ${invocations}회 있습니다(정확히 1회여야 합니다)`;
  // 인자는 첫 셸 구분자 앞까지만 읽는다. 뒤의 후행 명령(; echo exit=$? 등)은 인자 값에 섞이지 않는다.
  // 자르는 쪽을 고른 이유: 거부하면 이미 실행된 record 를 다시 기록할 수 없어(1회 규칙) 검수 라운드를 새로 해야 한다.
  // 값은 항상 "첫 구분자 앞"의 값만 쓰므로, 뒤에 붙인 다른 Writer 값은 영수증과 비교되지 않는다.
  const { head: recordHead, tail: recordTail } = splitRecordCommand(recordCommand);
  const tokens = recordHead.split(/\s+/);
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
  // 판정(RPL-556 4차): 영수증이 record 인자와 전부 일치하는 것(위 expected 비교)과 아래 종료 확인을 둘 다 요구한다.
  if (!result) return "record 실행 결과가 없습니다";
  // 꼬리가 없으면 record 자신의 종료 결과(is_error)를 본다.
  if (recordTail.trim() === "") {
    return result.is_error === true ? "record 실행 결과가 성공이 아닙니다" : null;
  }
  // 꼬리가 있으면 허용 형태(; echo exit=$?) 하나만 인정한다. 그 밖의 후행 명령은 record 결과를 알 수 없으므로 거부한다.
  if (!RECORD_TAIL_ALLOWED.test(recordTail)) return "record 명령 뒤의 후행 명령이 허용 형태(; echo exit=$?)가 아닙니다";
  // 허용 꼬리의 $? 는 record 의 종료 코드다. 출력의 마지막 비어 있지 않은 줄이 정확히 exit=0 이어야 한다.
  const outText = typeof result.content === "string" ? result.content : Array.isArray(result.content) ? result.content.map((b) => b?.text ?? "").join("\n") : "";
  const lastLine = (outText.split("\n").filter((x) => x.trim() !== "").pop() ?? "").trim();
  if (lastLine !== "exit=0") return "record 후행 출력의 마지막 줄이 exit=0 이 아닙니다(record 성공을 확인할 수 없습니다)";
  return null;
}

// bind 전용: 부모 세션 transcript 에서 nonce 를 담은 독립 검수 Agent 호출과 결과 agentId 가 같은지 본다.
// 부모 transcript 는 줄 단위로 스트리밍한다(실측 189MB 를 전부 메모리에 올리지 않는다). toolUseId 를 포함한 줄만 파싱한다.
// 상한(parentMaxBytes)은 주입할 수 있다. 기본값은 MAX_PARENT_BYTES_DEFAULT(4GiB). bind 한 번에만 쓰므로 가드 경로에는 넣지 않는다.
export function parentAgentProblem({ projectsRoot, projectDir, toolUseId, agentId, nonce, parentMaxBytes = MAX_PARENT_BYTES_DEFAULT }) {
  const parent = safeTranscript(projectsRoot, path.join(projectsRoot, `${projectDir}.jsonl`), parentMaxBytes);
  if (!parent) return "부모 세션 transcript 가 없거나 상한을 넘었습니다(결합 확인 불가, fail-closed)";
  let callOk = false;
  let resultAgentId;
  forEachLineSync(parent, (raw) => {
    if (!raw.includes(toolUseId)) return true;
    let l;
    try {
      l = JSON.parse(raw);
    } catch {
      return true;
    }
    const c = l.message?.content;
    if (!Array.isArray(c)) return true;
    for (const b of c) {
      if (b?.type === "tool_use" && b.id === toolUseId && b.name === "Agent" && b.input?.subagent_type === "independent-reviewer" && String(b.input.prompt ?? "").includes(nonce)) callOk = true;
      if (b?.type === "tool_result" && b.tool_use_id === toolUseId) resultAgentId = l.toolUseResult?.agentId;
    }
    return true;
  });
  if (!callOk) return "부모 세션에 이 nonce 를 담은 독립 검수 Agent 호출이 없습니다";
  if (resultAgentId !== agentId) return `부모 세션의 Agent 결과 agentId(${resultAgentId ?? "없음"})가 결합 대상과 다릅니다`;
  return null;
}

// 원장 항목을 원자적으로 새로 만든다: 임시 파일에 완성된 내용을 쓴 뒤 link 로 최종 이름을 만든다.
// link 는 최종 이름이 이미 있으면 실패하므로(EEXIST) 덮어쓰기가 없다. 반쯤 쓰인 파일이 보이지 않는다.
function writeOnce(file, value) {
  const text = `${JSON.stringify(value, null, 2)}\n`;
  const tmp = `${file}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  fs.writeFileSync(tmp, text, { flag: "wx", mode: 0o600 });
  try {
    fs.linkSync(tmp, file);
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
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

// bind: 영수증 1건을 검수 실행 1건에 묶는 원장을 쓴다. 실패하면 BindingError 를 던진다(원장 미기록).
export function bindClaudeReviewer({ root, projectsRoot, repo, pr, sha, nonce, agentId, receipt, parentMaxBytes = MAX_PARENT_BYTES_DEFAULT }) {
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
  const parent = parentAgentProblem({ projectsRoot, projectDir, toolUseId, agentId, nonce, parentMaxBytes });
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
