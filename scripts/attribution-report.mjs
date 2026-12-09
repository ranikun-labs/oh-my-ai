#!/usr/bin/env node
// RPL-461 slice 1: 최근 커밋의 작성자·공동 기여 trailer를 관측하는 읽기 전용 리포트.
// git log 한 번만 호출한다(execFile, 셸 문자열 조합 없음). 네트워크 호출·git 쓰기 명령 없음.
// 이메일 주소는 출력하지 않는다. 이메일 형태(@ 포함) 이름은 가리고, 메일은 noreply/기타/없음 종류로만 분류한다.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { pathToFileURL } from "node:url";

const execFileAsync = promisify(execFile);

export const DEFAULT_RANGE = "origin/master~20..origin/master";
// %x1f: 필드 구분, %x1e: 커밋 구분. 제목·본문에 들어가지 않는 제어 문자라 파싱이 안전하다.
const FORMAT = "--format=%H%x1f%an%x1f%cn%x1f%ae%x1f%ce%x1f%G?%x1f%B%x1e";
const FIELD_SEP = "\x1f";
const RECORD_SEP = "\x1e";
// 모델 trailer는 "Claude <모델명>" 형태만 모델로 본다(예: Claude Haiku 5.5). 그 밖의 Claude 이름은 사람 기여로 센다.
const MODEL_NAME_RE = /^Claude\s+(?:(?:Haiku|Sonnet|Opus)\b|\d)/i;

export function classifyEmail(email) {
  if (!email) return "없음";
  return /noreply/i.test(email) ? "noreply" : "기타";
}

export function redactName(name) {
  const trimmed = (name ?? "").trim();
  // 이름 칸에 이메일을 넣은 커밋이 있어도 출력에 주소가 새지 않게 한다.
  if (trimmed.includes("@")) return "[이메일 형태 이름 비공개]";
  return trimmed;
}

function parseCoAuthorLine(line) {
  const rest = line.slice(line.indexOf(":") + 1).trim();
  const m = /^(.*?)\s*<([^>]*)>$/.exec(rest);
  const rawName = m ? m[1] : rest;
  const email = m ? m[2] : "";
  return {
    name: redactName(rawName),
    emailDomain: classifyEmail(email),
    model: MODEL_NAME_RE.test(rawName.trim()),
  };
}

export function parseCommits(stdout) {
  return stdout
    .split(RECORD_SEP)
    .map(record => record.replace(/^\n+/, ""))
    .filter(record => record.trim() !== "")
    .map(record => {
      const [sha, authorName, committerName, authorEmail, committerEmail, signature, body = ""] =
        record.split(FIELD_SEP);
      const coAuthors = [];
      let hasSessionTrailer = false;
      for (const rawLine of body.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (/^co-authored-by:/i.test(line)) coAuthors.push(parseCoAuthorLine(line));
        if (/^claude-session:/i.test(line)) hasSessionTrailer = true;
      }
      const modelCount = coAuthors.filter(c => c.model).length;
      return {
        sha: sha.trim().slice(0, 12),
        author: redactName(authorName),
        authorEmailDomain: classifyEmail(authorEmail),
        committer: redactName(committerName),
        committerEmailDomain: classifyEmail(committerEmail),
        signature: (signature ?? "").trim() || "UNKNOWN",
        coAuthoredBy: {
          total: coAuthors.length,
          model: modelCount,
          human: coAuthors.length - modelCount,
        },
        hasModelTrailer: modelCount > 0,
        hasSessionTrailer,
      };
    });
}

export function summarize(commits) {
  const signature = {};
  for (const c of commits) signature[c.signature] = (signature[c.signature] ?? 0) + 1;
  return {
    commits: commits.length,
    withHumanCoAuthor: commits.filter(c => c.coAuthoredBy.human > 0).length,
    withModelTrailer: commits.filter(c => c.hasModelTrailer).length,
    withSessionTrailer: commits.filter(c => c.hasSessionTrailer).length,
    signature,
  };
}

export function parseArgs(argv) {
  const opts = { range: DEFAULT_RANGE, json: false, repo: process.cwd() };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const [flag, inlineValue] = arg.startsWith("--") && arg.includes("=") ? [arg.slice(0, arg.indexOf("=")), arg.slice(arg.indexOf("=") + 1)] : [arg, undefined];
    const takeValue = () => {
      if (inlineValue !== undefined) return inlineValue;
      const next = argv[++i];
      if (next === undefined) throw new Error(`${flag} 값이 필요합니다.`);
      return next;
    };
    if (flag === "--json") opts.json = true;
    else if (flag === "--range") opts.range = takeValue();
    else if (flag === "--repo") opts.repo = takeValue();
    else throw new Error(`알 수 없는 인자: ${flag}`);
  }
  // git 옵션으로 해석되지 않도록 '-'로 시작하는 범위는 거부한다.
  if (typeof opts.range !== "string" || opts.range === "" || opts.range.startsWith("-")) {
    throw new Error("--range 값이 올바르지 않습니다.");
  }
  return opts;
}

async function readLog({ range, repo }) {
  const { stdout } = await execFileAsync(
    "git",
    ["log", "--no-show-signature", FORMAT, range, "--"],
    { cwd: repo, maxBuffer: 64 * 1024 * 1024 },
  );
  return stdout;
}

function renderText(range, commits, summary) {
  const lines = [
    `커밋 범위: ${range} (${summary.commits}개)`,
    `사람 공동 기여 trailer 있는 커밋: ${summary.withHumanCoAuthor}`,
    `모델 trailer 있는 커밋: ${summary.withModelTrailer}`,
    `세션 trailer 있는 커밋: ${summary.withSessionTrailer}`,
    `서명 상태: ${Object.entries(summary.signature).map(([k, v]) => `${k}=${v}`).join(", ") || "없음"}`,
    "",
    "sha | author | committer | author메일 | committer메일 | 공동기여(전체/모델/사람) | 모델 | 세션 | 서명",
  ];
  for (const c of commits) {
    lines.push([
      c.sha,
      c.author,
      c.committer,
      c.authorEmailDomain,
      c.committerEmailDomain,
      `${c.coAuthoredBy.total}/${c.coAuthoredBy.model}/${c.coAuthoredBy.human}`,
      c.hasModelTrailer ? "Y" : "N",
      c.hasSessionTrailer ? "Y" : "N",
      c.signature,
    ].join(" | "));
  }
  return lines.join("\n");
}

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`attribution-report 인자 오류: ${err.message}\n`);
    process.exitCode = 2;
    return;
  }
  let stdout;
  try {
    stdout = await readLog(opts);
  } catch (err) {
    process.stderr.write(`attribution-report 실패: git log를 읽지 못했습니다(범위 ${opts.range} 확인).\n`);
    process.exitCode = 1;
    return;
  }
  const commits = parseCommits(stdout);
  const summary = summarize(commits);
  if (opts.json) {
    process.stdout.write(`${JSON.stringify({ range: opts.range, summary, commits }, null, 2)}\n`);
  } else {
    process.stdout.write(`${renderText(opts.range, commits, summary)}\n`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
