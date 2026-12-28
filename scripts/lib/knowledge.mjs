// RPL-295 docs 레포 AI 지식 구조 도구 (ohmyai knowledge init|manifest|check).
// 근거: shared-ai-architecture ADR-0008 §3.2 (docs 레포 4칸: 정본·adr/·decisions/·history/).
// 안전 경계:
//  - init 은 기본 계획만 출력한다. --apply 일 때만 "없는" 파일을 만든다(wx 플래그, 덮어쓰기 0건).
//  - manifest 는 기본 stdout 출력. --apply 일 때만 <root>/knowledge-manifest.json 을 쓴다.
//  - check 는 읽기 전용. 구조 오류 또는 목록 drift 면 exit 1.
//  - 상태값처럼 기존 관례와 어긋나는 값은 경고(warning)이며 실패시키지 않는다(Owner 결정, RPL-295).
// RPL-357 2단계: 판정 코어는 knowledge-core.mjs, 로컬 fs·git 읽기는 knowledge-local.mjs 가 맡는다. 이 파일은 CLI 조합·init·보고만 한다.
import fs from "node:fs";
import path from "node:path";
import { MANIFEST_FILE, UNLISTED_REASONS, buildManifestFromSource, coverageLine, serializeManifest } from "./knowledge-core.mjs";
import { createLocalSource } from "./knowledge-local.mjs";
import { INIT_PROBE_PATHS, planInitFromSnapshot } from "./knowledge-init-plan.mjs";
import { createInReview } from "./knowledge-in-review.mjs";
import { runKnowledgeCandidates } from "./knowledge-candidates.mjs";
import { runKnowledgeResolve } from "./knowledge-resolve.mjs";
import { runKnowledgeShow } from "./knowledge-show.mjs";

// 기존 공개 이름 유지(외부 import 호환).
export { MANIFEST_FILE, TEMPLATE_FILE, TYPES, STATUSES, UNLISTED_REASONS, parseFrontmatter, readMeta, serializeManifest, coverageLine } from "./knowledge-core.mjs";

// 로컬 docs 레포의 문서 목록(CLI 기본 경로). 로컬 원천 + 코어.
export function buildManifest(rootInput) {
  return buildManifestFromSource(createLocalSource(path.resolve(rootInput)));
}

// ---------- init ----------

function safeLstat(p) {
  try {
    return fs.lstatSync(p);
  } catch {
    return null;
  }
}

// init 계획은 순수 함수(knowledge-init-plan.mjs)가 판정한다. 여기서는 로컬 fs 로 스냅샷만 만든다(RPL-506 u1a).
export { FRONTMATTER_TEMPLATE } from "./knowledge-init-plan.mjs";

function lstatKind(root, rel) {
  const st = safeLstat(path.join(root, rel));
  if (!st) return null;
  if (st.isDirectory()) return "dir";
  if (st.isFile()) return "file";
  if (st.isSymbolicLink()) return "symlink";
  return "other";
}

// 반환: { root, actions: [{kind:"create"|"exists"|"manual", path, note, content?}], errors, warnings }
export function planInit(rootInput) {
  const root = path.resolve(rootInput);
  const kinds = {};
  for (const rel of INIT_PROBE_PATHS) {
    const kind = lstatKind(root, rel);
    if (kind) kinds[rel] = kind;
  }
  return planInitFromSnapshot({ root, label: rootInput, repoName: path.basename(root), kinds, source: createLocalSource(root) });
}

// 없는 파일만 만든다. 쓰기 전에 모든 대상의 부모 경로가 레포 안인지 먼저 확인한다(심볼릭 링크로 밖으로 나가면 전부 거부, 부분 쓰기 없음).
function nearestExisting(p) {
  let cur = p;
  while (!safeLstat(cur)) cur = path.dirname(cur);
  return fs.realpathSync(cur);
}

export function applyInit(plan) {
  const realRoot = fs.realpathSync(plan.root);
  const creates = plan.actions.filter(a => a.kind === "create");
  for (const a of creates) {
    const real = nearestExisting(path.dirname(path.join(plan.root, a.path)));
    if (real !== realRoot && !real.startsWith(`${realRoot}${path.sep}`)) {
      throw new Error(`refusing to write outside repository: ${a.path}`);
    }
  }
  const written = [];
  for (const a of creates) {
    const target = path.join(plan.root, a.path);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    try {
      fs.writeFileSync(target, a.content, { encoding: "utf8", flag: "wx" });
      written.push(a.path);
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
    }
  }
  return written;
}

// ---------- check 보고 (RPL-348) ----------
// 목록에 안 올라간 문서를 사람이 보게 한다. 병합은 막지 않는다(Owner 결정 2026-12-08 "A안 알려만 주기").
const UNLISTED_LABEL = Object.freeze({
  unlisted_no_id: "id 없음·기록 칸 밖",
  index_readme: "기록 칸 README",
  internal: "internal",
  ignored: "gitignore",
  invalid_id: "id 형식 불일치",
});
const TEXT_LIST_LIMIT = 20;
const ANNOTATION_LIMIT = 50;
// 목록 문제 경로로 보고 목록·요약·annotation 에 싣는 사유(경고 항목과 별도).
const PROBLEM_REASONS = new Set(["unlisted_no_id", "invalid_id"]);

// GitHub workflow command 이스케이프(메시지: % \r \n, 속성: 여기에 : , 추가).
export function ghEscapeMessage(s) {
  return String(s).replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
}
export function ghEscapeProperty(s) {
  return ghEscapeMessage(s).replace(/:/g, "%3A").replace(/,/g, "%2C");
}

function unlistedSummaryText(c) {
  return UNLISTED_REASONS.map(r => `${UNLISTED_LABEL[r]} ${c[r] ?? 0}`).join(", ");
}

// 텍스트 출력: "목록에 없는 문서 N개 (사유별 수)" + id 없음·형식 불일치 경로(최대 20개).
export function printUnlisted(built, out) {
  const total = built.unlisted.length;
  out(`목록에 없는 문서 ${total}개 (${unlistedSummaryText(built.coverage.unlisted)})`);
  const problems = built.unlisted.filter(u => PROBLEM_REASONS.has(u.reason));
  for (const u of problems.slice(0, TEXT_LIST_LIMIT)) out(`  - ${u.path} (${UNLISTED_LABEL[u.reason]})`);
  if (problems.length > TEXT_LIST_LIMIT) out(`  외 ${problems.length - TEXT_LIST_LIMIT}개`);
}

function realOrResolved(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

// GITHUB_WORKSPACE 기준 상대경로(슬래시). 워크스페이스 밖이거나 계산 불가면 null → file= 없이 낸다.
export function workspaceRelative(abs, env = process.env) {
  const ws = env.GITHUB_WORKSPACE;
  if (!ws) return null;
  const rel = path.relative(realOrResolved(ws), realOrResolved(abs));
  if (!rel || rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return null;
  return rel.split(path.sep).join("/");
}

// annotation 목록: 경고(warnItems 순서) + unlisted_no_id. invalid_id 는 이미 경고가 있어 중복하지 않는다.
export function annotationItems(built, target, env = process.env) {
  const items = [];
  for (const w of built.warnItems) {
    const msg = w.path && w.message.startsWith(`${w.path}: `) ? w.message.slice(w.path.length + 2) : w.message;
    items.push({ path: w.path, message: msg });
  }
  for (const u of built.unlisted) {
    if (u.reason === "unlisted_no_id") {
      items.push({ path: u.path, message: "목록에 없는 문서: id 없음·기록 칸 밖이라 knowledge 목록에서 빠진다 (머리말 id 추가 또는 기록 칸 이동)" });
    }
  }
  return items.map(it => ({
    file: it.path ? workspaceRelative(path.join(target, it.path), env) : null,
    message: it.message,
  }));
}

// GITHUB_ACTIONS=true 일 때만 annotation을 stdout에 낸다. 상한 초과분은 마지막 "외 N개" 1줄.
export function emitAnnotations(items, out) {
  for (const it of items.slice(0, ANNOTATION_LIMIT)) {
    const prop = it.file ? ` file=${ghEscapeProperty(it.file)}` : "";
    out(`::warning${prop}::${ghEscapeMessage(it.message)}`);
  }
  if (items.length > ANNOTATION_LIMIT) out(`외 ${items.length - ANNOTATION_LIMIT}개`);
}

// 실패해도 검사 결과에는 영향을 주지 않는다(쓰기 오류는 무시).
export function buildStepSummary(built, { pass, drift, target, env = process.env }) {
  const lines = [];
  lines.push(`## knowledge check: ${pass ? "PASS" : "FAIL"}`, "");
  lines.push("| 항목 | 값 |", "| --- | --- |");
  lines.push(`| 목록 수 | ${built.manifest.documents.length} |`);
  lines.push(`| 목록에 없는 문서 | ${built.unlisted.length} |`);
  lines.push(`| 경고 수 | ${built.warnings.length} |`);
  lines.push(`| 오류 수 | ${built.errors.length}${drift ? " (목록 drift 있음)" : ""} |`);
  lines.push("", `목록에 없는 문서 사유: ${unlistedSummaryText(built.coverage.unlisted)}`, "");
  const seen = new Map();
  for (const it of annotationItems(built, target, env)) {
    if (!it.file || seen.has(it.file)) continue;
    seen.set(it.file, it.message);
  }
  for (const u of built.unlisted) {
    if (!PROBLEM_REASONS.has(u.reason)) continue;
    const file = workspaceRelative(path.join(target, u.path), env) ?? u.path;
    if (!seen.has(file)) seen.set(file, UNLISTED_LABEL[u.reason]);
  }
  if (seen.size) {
    lines.push("상위 경로 (최대 20개):");
    for (const [file, msg] of [...seen].slice(0, TEXT_LIST_LIMIT)) {
      lines.push(`- \`${file.replace(/`/g, "")}\`: ${String(msg).replace(/\|/g, "\\|").replace(/\r?\n/g, " ")}`);
    }
    if (seen.size > TEXT_LIST_LIMIT) lines.push(`- 외 ${seen.size - TEXT_LIST_LIMIT}개`);
    lines.push("");
  }
  return `${lines.join("\n")}\n`;
}

function appendStepSummary(text, env = process.env) {
  const file = env.GITHUB_STEP_SUMMARY;
  if (!file) return;
  try {
    fs.appendFileSync(file, text, "utf8");
  } catch {
    // 요약 쓰기 실패는 검사 결과에 영향이 없다.
  }
}

// ---------- CLI ----------

const USAGE = [
  "usage: ohmyai knowledge init <docs-repo> [--apply]       4칸 구조 계획 (기본 dry-run). --apply: 없는 파일만 생성",
  "       ohmyai knowledge resolve [--topic \"text\"] [--repos a,b] [--sort relevance] [--format json|text]   작업 주제의 현재 유효 docs 문서 선택 (ADR-0009)",
  "       ohmyai knowledge show <문서 id> [--repos a,b] [--types ...] [--offset N] [--include-draft] [--no-partial] [--offline] [--root <dir>] [--format json|text]   현재 판정된 문서 본문을 고정 커밋에서 읽는다. 긴 본문은 --offset 으로 이어 읽는다 (RPL-608)",
  "       ohmyai knowledge manifest <docs-repo> [--apply]   문서 목록 JSON 출력. --apply: knowledge-manifest.json 쓰기",
  "       ohmyai knowledge check <docs-repo>                목록이 원본과 다르거나 구조 오류면 exit 1",
];

// repoRoot: 하네스 설치본. DEV 채널인지 확인할 때만 쓴다. 없으면 "검토 중" 확인을 하지 않는다.
export function runKnowledge(args, { out, err, cwd = process.cwd(), env = process.env, repoRoot = null }) {
  const [sub, ...rest] = args;
  const inReview = repoRoot && (sub === "resolve" || sub === "show") ? createInReview({ repoRoot, env }) : null;
  // RPL-319: resolve 는 docs 레포 positional 이 없고 설정 파일의 레포 목록을 읽는다. 로직은 knowledge-resolve.mjs.
  if (sub === "resolve") return runKnowledgeResolve(rest, { out, err, cwd, env, inReview });
  // RPL-608: show 는 resolve 와 같은 판정으로 본문 하나를 읽는다. 로직은 knowledge-show.mjs.
  if (sub === "show") return runKnowledgeShow(rest, { out, err, cwd, env, inReview });
  // RPL-608: 본문 후보. 기본 꺼짐이고 이용자에게 제공하기 전이라 USAGE 에 싣지 않는다.
  if (sub === "candidates") return runKnowledgeCandidates(rest, { out, err, cwd, env });
  let apply = false;
  const positional = [];
  for (const a of rest) {
    if (a === "--apply") apply = true;
    else if (a.startsWith("-")) {
      err(`unknown argument: ${a}`);
      USAGE.forEach(l => out(l));
      return 2;
    } else positional.push(a);
  }
  if (!["init", "manifest", "check"].includes(sub) || positional.length !== 1 || (sub === "check" && apply)) {
    if (sub && !["init", "manifest", "check", "resolve", "help", "--help", "-h"].includes(sub)) err(`unknown knowledge command: ${sub}`);
    USAGE.forEach(l => out(l));
    return sub === "help" || sub === "--help" || sub === "-h" ? 0 : 2;
  }
  const target = path.resolve(cwd, positional[0]);
  if (!safeLstat(target)?.isDirectory()) {
    err(`not a directory: ${positional[0]}`);
    return 2;
  }

  if (sub === "init") {
    const plan = planInit(target);
    for (const w of plan.warnings) err(`warning: ${w}`);
    out(`knowledge init ${apply ? "(apply)" : "(dry-run)"}: ${target}`);
    for (const a of plan.actions) out(`  ${a.kind.padEnd(6)} ${a.path}  — ${a.note}`);
    out(coverageLine(plan.coverage));
    if (!apply) {
      const n = plan.actions.filter(a => a.kind === "create").length;
      out(n ? `dry-run: ${n}개 파일 생성 예정. 쓰려면 --apply` : "변경 없음");
      return 0;
    }
    let written;
    try {
      written = applyInit(plan);
    } catch (e) {
      err(`error: ${e.message}`);
      return 1;
    }
    out(written.length ? `written: ${written.length}개` : "변경 없음");
    return 0;
  }

  const built = buildManifest(target);
  for (const w of built.warnings) err(`warning: ${w}`);
  for (const e of built.errors) err(`error: ${e}`);
  const json = serializeManifest(built.manifest);
  const manifestPath = path.join(target, MANIFEST_FILE);

  if (sub === "manifest") {
    if (built.errors.length > 0) {
      err(`${built.errors.length} structural error(s); manifest not written`);
      err(coverageLine(built.coverage));
      return 1;
    }
    if (!apply) {
      process.stdout.write(json);
      err(coverageLine(built.coverage));
      return 0;
    }
    const prev = safeLstat(manifestPath);
    if (prev && !prev.isFile()) {
      err(`refusing to write: ${MANIFEST_FILE} is not a regular file`);
      return 1;
    }
    const same = prev && fs.readFileSync(manifestPath, "utf8") === json;
    if (!same) fs.writeFileSync(manifestPath, json, "utf8");
    out(same ? `${MANIFEST_FILE}: 변경 없음` : `${MANIFEST_FILE}: written (${built.manifest.documents.length}건)`);
    out(coverageLine(built.coverage));
    return 0;
  }

  // check
  out(coverageLine(built.coverage));
  let fail = built.errors.length > 0;
  let drift = false;
  const cur = safeLstat(manifestPath)?.isFile() ? fs.readFileSync(manifestPath, "utf8") : null;
  if (cur === null) {
    err(`drift: ${MANIFEST_FILE} missing (run: ohmyai knowledge manifest <docs-repo> --apply)`);
    fail = true;
    drift = true;
  } else if (cur !== json) {
    err(`drift: ${MANIFEST_FILE} differs from sources (run: ohmyai knowledge manifest <docs-repo> --apply)`);
    fail = true;
    drift = true;
  }
  printUnlisted(built, out);
  if (process.env.GITHUB_ACTIONS === "true") emitAnnotations(annotationItems(built, target), out);
  appendStepSummary(buildStepSummary(built, { pass: !fail, drift, target }));
  out(fail ? "knowledge check: FAIL" : "knowledge check: PASS");
  return fail ? 1 : 0;
}
