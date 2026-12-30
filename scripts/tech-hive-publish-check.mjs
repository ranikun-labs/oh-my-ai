#!/usr/bin/env node
// RPL-196 Tech Hive publish gate.
//   check    --draft <file> [--original <file>] [--json]   exit 0 PASS, 1 BLOCK, 2 usage
//   register --original <file> (--content-id <id> | --parent-id <id> --title <t>) [--ttl-hours <n>]
//   hook     Claude PreToolUse: reads the hook JSON on stdin.
//   visual   --manifest <json> [--attachments <json>] [--body <file>] [--downloads <dir>] [--render <json>] [--json]
//            RPL-684 step checker for figures and their sources. COMPLETE exit 0, PARTIAL exit 3, bad input exit 2.
//            Relative manifest paths are resolved from the manifest's folder. Output never includes URLs or commands.
// Hook contract: deny only a Tech Hive publish that is declared (registered
// manifest, or target IDs from ~/.config/oh-my-ai/tech-hive.json or
// OH_MY_AI_TECH_HIVE_TARGET_IDS) and fails the check.
// Any checker error fails open, and a pass never emits "allow", so normal
// permission prompts are unchanged. Codex enforcement is a known gap.
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  VisualInputError,
  checkPublishDraft,
  checkVisualPublish,
  formatReport,
  formatVisualReport,
  normalizeAttachments,
  parseRenderObservations,
  parseVisualManifest,
} from "./lib/tech-hive-publish-check.mjs";

const CONFLUENCE_WRITE = /^mcp__.+__(createConfluenceContent|updateConfluenceContent|createConfluencePage|updateConfluencePage)$/;
const MAX_INPUT_BYTES = 8 * 1024 * 1024;

function stateDir(env = process.env) {
  const base = env.XDG_STATE_HOME || path.join(env.HOME || os.homedir(), ".local", "state");
  return path.join(base, "oh-my-ai", "tech-hive", "publish-manifests");
}

function option(args, name) {
  const index = args.indexOf(name);
  return index === -1 ? null : args[index + 1] ?? null;
}

function usage(message) {
  if (message) process.stderr.write(`${message}\n`);
  process.stderr.write("usage: tech-hive-publish-check.mjs check --draft <file> [--original <file>] [--json]\n"
    + "       tech-hive-publish-check.mjs register --original <file> (--content-id <id> | --parent-id <id> --title <t>) [--ttl-hours <n>]\n"
    + "       tech-hive-publish-check.mjs hook < claude-pre-tool-use.json\n"
    + "       tech-hive-publish-check.mjs visual --manifest <json> [--attachments <json>] [--body <file>] [--downloads <dir>] [--render <json>] [--json]\n");
  process.exit(2);
}

// 입력 오류 메시지에는 경로를 넣지 않는다(파일 이름·이유만).
function die(message) {
  process.stderr.write(`${message}\n`);
  process.exit(2);
}

function readJsonFile(file, what) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return die(`${what}: JSON을 읽을 수 없습니다`);
  }
}

const sha256 = (buffer) => crypto.createHash("sha256").update(buffer).digest("hex");

// 본문 파일: getConfluenceContent 응답 JSON(data.body.value, data.id) 또는 HTML 그대로.
function readBodyFile(file) {
  let raw;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch {
    return die("본문 파일을 읽을 수 없습니다");
  }
  let parsed = null;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { html: raw, id: null };
  }
  const value = parsed?.data?.body?.value ?? parsed?.body?.value;
  if (typeof value !== "string") die("본문 파일: getConfluenceContent 응답에 data.body.value가 없습니다");
  const id = parsed?.data?.id ?? parsed?.id ?? null;
  const updatedAt = parsed?.data?.metadata?.version?.createdAt ?? null;
  return { html: value, id: id === null ? null : String(id), updatedAt: typeof updatedAt === "string" ? updatedAt : null };
}

function cmdVisual(args) {
  const manifestPath = option(args, "--manifest");
  if (!manifestPath) usage("--manifest is required");
  let manifest;
  try {
    manifest = parseVisualManifest(readJsonFile(manifestPath, "manifest"));
  } catch (error) {
    if (error instanceof VisualInputError) die(`manifest 오류: ${error.message}`);
    throw error;
  }
  const baseDir = path.dirname(path.resolve(manifestPath));
  const local = new Map();
  const localPaths = new Map();
  for (const f of manifest.files) {
    const full = path.isAbsolute(f.path) ? f.path : path.resolve(baseDir, f.path);
    localPaths.set(f.name, full);
    let size = null;
    let digest = null;
    let text = null;
    try {
      if (fs.statSync(full).isFile()) {
        const buffer = fs.readFileSync(full);
        size = buffer.length;
        digest = sha256(buffer);
        if (size > 0 && /\.(html?|svg)$/i.test(f.name)) text = buffer.toString("utf8");
      }
    } catch {
      // 없는 파일은 prepare 단계 FAIL로 남긴다.
    }
    local.set(f.name, { size, sha256: digest, text });
  }
  const attachPath = option(args, "--attachments");
  const attachments = attachPath ? normalizeOrDie(() => normalizeAttachments(readJsonFile(attachPath, "첨부 목록"))) : undefined;
  const bodyPath = option(args, "--body");
  const body = bodyPath ? readBodyFile(bodyPath) : undefined;
  const downloadsDir = option(args, "--downloads");
  // 내려받은 파일이 로컬 원본과 같은 실제 경로(심볼릭 링크 포함)면 내려받은 증거가 아니다.
  const downloadsSameAsLocal = new Set();
  const downloads = downloadsDir
    ? new Map(manifest.files.map((f) => {
      const file = path.join(downloadsDir, f.name);
      try {
        if (!fs.statSync(file).isFile()) return [f.name, null];
        if (fs.realpathSync(file) === fs.realpathSync(localPaths.get(f.name))) downloadsSameAsLocal.add(f.name);
        return [f.name, sha256(fs.readFileSync(file))];
      } catch {
        return [f.name, null];
      }
    }))
    : undefined;
  const renderPath = option(args, "--render");
  const render = renderPath ? normalizeOrDie(() => parseRenderObservations(readJsonFile(renderPath, "렌더 관찰"))) : undefined;
  const report = checkVisualPublish({ manifest, attachments, body, downloads, downloadsSameAsLocal, local, render });
  process.stdout.write(args.includes("--json") ? `${JSON.stringify(report, null, 2)}\n` : `${formatVisualReport(report)}\n`);
  process.exit(report.verdict === "COMPLETE" ? 0 : 3);
}

function normalizeOrDie(fn) {
  try {
    return fn();
  } catch (error) {
    if (error instanceof VisualInputError) die(`입력 오류: ${error.message}`);
    throw error;
  }
}

function cmdCheck(args) {
  const draftPath = option(args, "--draft");
  if (!draftPath) usage("--draft is required");
  const originalPath = option(args, "--original");
  const report = checkPublishDraft(fs.readFileSync(draftPath, "utf8"), {
    original: originalPath ? fs.readFileSync(originalPath, "utf8") : undefined,
  });
  process.stdout.write(args.includes("--json") ? `${JSON.stringify(report, null, 2)}\n` : `${formatReport(report)}\n`);
  process.exit(report.verdict === "PASS" ? 0 : 1);
}

function cmdRegister(args) {
  const originalPath = option(args, "--original");
  const contentId = option(args, "--content-id");
  const parentId = option(args, "--parent-id");
  if (!originalPath || (!contentId && !parentId)) usage("--original and --content-id or --parent-id are required");
  // A parent alone would also match every sibling created under it.
  if (!contentId && !String(option(args, "--title") || "").trim()) usage("--parent-id requires --title of the page being created");
  const ttlHours = Number(option(args, "--ttl-hours") ?? 24);
  if (!Number.isFinite(ttlHours) || ttlHours < 0) usage("--ttl-hours must be a non-negative number");
  const original = fs.readFileSync(originalPath, "utf8");
  const sha = crypto.createHash("sha256").update(original).digest("hex");
  const dir = stateDir();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  // Snapshot the approved original so later edits to the working file cannot
  // silently lower the comparison baseline.
  const snapshot = path.join(dir, `${sha.slice(0, 16)}.original`);
  fs.writeFileSync(snapshot, original, { mode: 0o600 });
  const manifest = {
    schema: 1,
    content_id: contentId || null,
    parent_id: parentId || null,
    title: option(args, "--title"),
    original_path: snapshot,
    original_sha256: sha,
    created_at: new Date().toISOString(),
    expires_at: new Date(Date.now() + ttlHours * 3600 * 1000).toISOString(),
  };
  const titleKey = crypto.createHash("sha256").update(normTitle(option(args, "--title") || "")).digest("hex").slice(0, 12);
  const file = path.join(dir, `${contentId ? `content-${contentId}` : `parent-${parentId}-${titleKey}`}.json`);
  fs.writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
  process.stdout.write(`registered: ${file}\n`);
}

function idFromUrl(url) {
  const match = typeof url === "string" && url.match(/\/(?:pages|folder|database|blog)\/(\d+)/);
  return match ? match[1] : null;
}

const normTitle = (title) => String(title).normalize("NFC").replace(/\s+/g, " ").trim().toLowerCase();

function targetOf(input) {
  const parent = input.parent && typeof input.parent === "object" ? input.parent : {};
  return {
    contentId: String(input.contentId ?? input.pageId ?? idFromUrl(input.contentUrl) ?? "") || null,
    parentId: String(parent.parentContentId ?? input.parentId ?? idFromUrl(parent.parentContentUrl) ?? "") || null,
    title: typeof input.title === "string" ? normTitle(input.title) : null,
  };
}

function bodyOf(input) {
  const body = input.body;
  if (typeof body === "string") return { value: body, format: String(input.contentFormat || "markdown").toLowerCase() };
  if (body && typeof body === "object" && typeof body.value === "string") {
    return { value: body.value, format: String(body.format || "").toLowerCase() };
  }
  return null;
}

function findManifest(target, env) {
  let entries;
  try {
    entries = fs.readdirSync(stateDir(env)).filter((name) => name.endsWith(".json"));
  } catch {
    return null;
  }
  const now = Date.now();
  for (const name of entries.sort()) {
    let manifest;
    try {
      manifest = JSON.parse(fs.readFileSync(path.join(stateDir(env), name), "utf8"));
    } catch {
      continue; // A broken manifest must not block unrelated writes.
    }
    if (!manifest || manifest.schema !== 1 || !(Date.parse(manifest.expires_at) > now)) continue;
    if ((target.contentId && manifest.content_id === target.contentId)
      || (target.parentId && manifest.parent_id === target.parentId
        && typeof manifest.title === "string" && target.title === normTitle(manifest.title))) return manifest;
  }
  return null;
}

// Personal, never committed: ${XDG_CONFIG_HOME:-~/.config}/oh-my-ai/tech-hive.json
// {"target_ids": ["<folder or page id>", ...]}. Merged with OH_MY_AI_TECH_HIVE_TARGET_IDS.
function configFileIds(env) {
  const base = env.XDG_CONFIG_HOME && path.isAbsolute(env.XDG_CONFIG_HOME)
    ? env.XDG_CONFIG_HOME : path.join(env.HOME || os.homedir(), ".config");
  try {
    const data = JSON.parse(fs.readFileSync(path.join(base, "oh-my-ai", "tech-hive.json"), "utf8"));
    return Array.isArray(data?.target_ids) ? data.target_ids.map((id) => String(id).trim()).filter(Boolean) : [];
  } catch {
    return []; // Missing or broken personal config never blocks Confluence work.
  }
}

function configuredTarget(target, env) {
  const ids = String(env.OH_MY_AI_TECH_HIVE_TARGET_IDS || "").split(",").map((id) => id.trim()).filter(Boolean);
  ids.push(...configFileIds(env));
  return ids.includes(target.contentId) || ids.includes(target.parentId);
}

function deny(reason) {
  return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } };
}

function note(text) {
  return { hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: text } };
}

/** Returns the hook output object, or null for no opinion. Never throws. */
export function evaluateHook(rawInput, env = process.env) {
  try {
    const event = JSON.parse(rawInput);
    if (!CONFLUENCE_WRITE.test(String(event?.tool_name || ""))) return null;
    const input = event.tool_input && typeof event.tool_input === "object" ? event.tool_input : {};
    const target = targetOf(input);
    const manifest = findManifest(target, env);
    const configured = configuredTarget(target, env);
    if (!manifest && !configured) return null;

    const body = bodyOf(input);
    if (!body) {
      if (Array.isArray(input.edits) && input.edits.length > 0) {
        return deny("Tech Hive 게시 검사: 부분 편집(edits)으로는 승인 원본 대비 전체 본문 보존을 검사할 수 없습니다. "
          + "전체 본문(body)으로 게시하거나, Tech Hive 연구 게시가 아니라면 해당 등록(manifest)을 해제한 뒤 다시 시도하세요.");
      }
      return null; // Title/width/header-only changes carry no research content.
    }
    if (!["html", "markdown", "storage", "wiki", ""].includes(body.format)) return null; // csv/svg/url objects

    let original;
    if (manifest) {
      try {
        original = fs.readFileSync(manifest.original_path, "utf8");
      } catch {
        return note("Tech Hive 게시 검사: 등록된 승인 원본을 읽지 못해 검사를 건너뛰었습니다(fail-open). 보존 비교는 NOT_RUN입니다.");
      }
    }
    const report = checkPublishDraft(body.value, { original });
    if (report.verdict === "BLOCK") {
      return deny(`Tech Hive 게시 전 검사에서 막혔습니다. 승인된 원본을 줄이거나 다시 요약하지 말고 누락을 복원한 뒤 다시 게시하세요.\n${formatReport(report)}`);
    }
    return note(formatReport(report));
  } catch {
    return null; // Checker failure never blocks Confluence work.
  }
}

function readStdin() {
  try {
    const buffer = fs.readFileSync(0);
    return buffer.length > MAX_INPUT_BYTES ? "" : buffer.toString("utf8");
  } catch {
    return "";
  }
}

export function runHookCli() {
  const output = evaluateHook(readStdin());
  if (output) process.stdout.write(`${JSON.stringify(output)}\n`);
  process.exit(0);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname);
if (isMain) {
  const [command, ...rest] = process.argv.slice(2);
  if (command === "check") cmdCheck(rest);
  else if (command === "register") cmdRegister(rest);
  else if (command === "hook") runHookCli();
  else if (command === "visual") cmdVisual(rest);
  else usage(command ? `unknown command: ${command}` : "");
}
