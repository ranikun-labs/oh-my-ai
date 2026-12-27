#!/usr/bin/env node
// RPL-166: Jira tracking check on git's pre-push protocol.
// git expands every push form (refspecs, `:`, --all, --mirror, remote.*.push, push.default, aliases) and passes the refs it
// really sends on stdin: "<local ref> <local sha> <remote ref> <remote sha>" per line. The check runs here, not on the
// command string. Chained from hooks/git-identity/pre-push, which replays the same stdin to every check.
// Only opted-in repositories (OPT_IN_MARKER) are checked. Usage: jira-tracking-pre-push.mjs <remote-name> <remote-url>
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { branchNameVerdict, findRplKeys, isCloudSession, isEnforcedContext, isRanikunRepoSlug, resolveGuardContext, remoteOwnerOf, hasUnclearOwner, UNCLEAR_OWNER_HINT } from "./lib/jira-tracking-guard.mjs";
import { redactGitError, sanitizeUrl } from "./lib/remote-redaction.mjs";

const ZERO_SHA = /^0+$/u;
const LOG_CHUNK = 200;
const ERROR_LIMIT = 300;

function git(args, cwd) {
  const result = spawnSync("git", args, { cwd, encoding: "utf8", timeout: 20000, maxBuffer: 64 * 1024 * 1024 });
  // Not shortened here: the caller redacts the whole message first. A cut address can no longer be recognised as one.
  if (result.status !== 0) throw Object.assign(new Error(`git ${args[0]} failed: ${String(result.stderr ?? "").trim()}`), { status: result.status });
  return result.stdout;
}

// Judges each pushed ref. Returns the blocked refs with the reason; an empty list means every ref passes.
// Deletions (local sha all zeros) are allowed: they carry no new commits (documented decision, RPL-166).
// A ref passes when its name carries a key, or when every commit git would send carries a key.
export function evaluatePrePushLines(lines, { cwd, remoteName, run = git }) {
  const blocked = [];
  for (const line of lines) {
    const fields = line.trim().split(/\s+/u);
    if (fields.length !== 4) {
      blocked.push({ ref: line.trim() || "(빈 줄)", reason: "pre-push 입력 형식이 올바르지 않음(fail-closed)" });
      continue;
    }
    const [, localSha, remoteRef, remoteSha] = fields;
    if (ZERO_SHA.test(localSha)) continue;
    if (localSha === remoteSha) continue;
    if (findRplKeys(remoteRef).size) continue;
    // New branch: commits not on any remote-tracking ref of this remote. Update: commits after the remote's sha.
    const revArgs = ZERO_SHA.test(remoteSha)
      ? ["rev-list", localSha, "--not", `--remotes=${remoteName}`]
      : ["rev-list", localSha, "--not", remoteSha];
    const shas = run(revArgs, cwd).split("\n").filter(Boolean);
    if (!shas.length) {
      blocked.push({ ref: remoteRef, reason: "새 커밋이 없고 ref 이름에도 RPL 키가 없음" });
      continue;
    }
    const messages = new Map();
    for (let index = 0; index < shas.length; index += LOG_CHUNK) {
      const chunk = shas.slice(index, index + LOG_CHUNK);
      const out = run(["log", "--no-walk=unsorted", "--format=%H%x1f%B%x1e", ...chunk], cwd);
      for (const record of out.split("\x1e")) {
        const text = record.trim();
        if (!text) continue;
        const sep = text.indexOf("\x1f");
        messages.set(text.slice(0, sep), text.slice(sep + 1));
      }
    }
    // A missing record is an unverified commit: fail closed rather than assume it carries a key.
    if (messages.size !== shas.length) {
      blocked.push({ ref: remoteRef, reason: "커밋 메시지를 모두 읽지 못함(fail-closed)" });
      continue;
    }
    const missing = shas.filter(sha => !findRplKeys(messages.get(sha)).size);
    if (missing.length) {
      const sample = missing.slice(0, 3).map(sha => sha.slice(0, 10)).join(", ");
      blocked.push({ ref: remoteRef, reason: `RPL 키 없는 커밋 ${missing.length}개(예: ${sample})` });
    }
  }
  return blocked;
}

// RPL-392: the branch-name rule on the refs git really sends. A new remote branch (remote sha all zeros) with a non-matching
// name is blocked. An update of a branch the remote already has is only warned: an open PR's branch cannot be renamed.
// RPL-392: options.strictClaude (Ranikun repository) blocks a new `claude/*` remote branch; an existing one is only warned.
export function evaluatePrePushBranchNames(lines, options = {}) {
  const blocked = [];
  const warnings = [];
  for (const line of lines) {
    const fields = line.trim().split(/\s+/u);
    if (fields.length !== 4) continue; // malformed input is reported by evaluatePrePushLines (fail-closed)
    const [, localSha, remoteRef, remoteSha] = fields;
    if (ZERO_SHA.test(localSha) || localSha === remoteSha || !remoteRef.startsWith("refs/heads/")) continue;
    const verdict = branchNameVerdict(remoteRef.slice("refs/heads/".length), { strictClaude: options.strictClaude === true });
    if (!verdict) continue;
    if (verdict.warn) {
      warnings.push(verdict.warn);
    } else if (ZERO_SHA.test(remoteSha)) {
      blocked.push({ ref: remoteRef, reason: verdict.deny });
    } else {
      warnings.push(`기존 원격 브랜치 갱신 경고 (RPL-392): \`${remoteRef}\`은 이름 규칙에 맞지 않지만 이미 원격에 있어 이번 push는 허용합니다.`);
    }
  }
  return { blocked, warnings };
}

// Hook entry: returns the exit status and the message for stderr. Opt-in is decided from the repository git runs in.
// RPL-392 (review MAJOR-01): the owner comes from the remote URL git passes (argv[1]), so a non-origin remote or a pushurl is
// judged by the URL it really pushes to. Only the owner and the marker are judged here; branch names come from stdin.
// Enforcement: opted-in repositories, plus cloud sessions whose owner is Ranikun or cannot be determined.
export function runPrePushCli(argv, stdinText, { cwd = process.cwd(), run = git } = {}) {
  const remoteName = argv[0] ?? "";
  const remoteUrl = argv[1] ?? "";
  const cloud = isCloudSession();
  const marker = resolveGuardContext({ cwd, gitDir: null, workTree: null }, {});
  const owner = remoteOwnerOf(remoteUrl);
  const enforcedHere = isEnforcedContext({ optedIn: marker.optedIn, ownerSlug: owner }, cloud);
  if (!enforcedHere) return { status: 0, stderr: "" };
  try {
    const lines = String(stdinText ?? "").split("\n").filter(line => line.trim() !== "");
    const names = evaluatePrePushBranchNames(lines, { strictClaude: isRanikunRepoSlug(owner) });
    const keyBlocked = evaluatePrePushLines(lines, { cwd, remoteName, run });
    const seen = new Set(names.blocked.map(item => item.ref));
    const blocked = [...names.blocked, ...keyBlocked.filter(item => !seen.has(item.ref))];
    const warnings = names.warnings.map(text => `${text}\n`).join("");
    if (!blocked.length) return { status: 0, stderr: warnings };
    const details = blocked.map(item => `  - ${item.ref}: ${item.reason}`).join("\n");
    return {
      status: 1,
      stderr: `Jira 추적 키 없음 또는 브랜치 이름 규칙 위반으로 push를 차단합니다 (RPL-166·RPL-392 pre-push, 원격 ${sanitizeUrl(remoteName) || "(이름 없음)"}).\n${details}\n`
        + "해결: 브랜치를 `<type>/RPL-<번호>-<설명>`으로 만들고, 필요하면 모든 새 커밋 메시지에 RPL-<번호> 키를 넣으세요. 기존 RPL 이슈에 연결할지 새 티켓을 만들지 사용자가 고르게 하세요.\n"
        + (!marker.optedIn && hasUnclearOwner(remoteUrl) ? `${UNCLEAR_OWNER_HINT}\n` : "")
        + warnings,
    };
  } catch (error) {
    // `git push <url>` passes the URL itself as the remote name, so it can appear in git's own error text.
    const detail = redactGitError(error?.message ?? "unknown", remoteName, error?.status ?? "unknown").slice(0, ERROR_LIMIT);
    return { status: 1, stderr: `Jira 추적 검사 실패로 push를 차단합니다 (RPL-166 pre-push, fail-closed): ${detail}\n` };
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  let stdinText = "";
  try {
    stdinText = fs.readFileSync(0, "utf8");
  } catch {
    stdinText = "";
  }
  const result = runPrePushCli(process.argv.slice(2), stdinText);
  if (result.stderr) process.stderr.write(result.stderr);
  process.exitCode = result.status;
}
