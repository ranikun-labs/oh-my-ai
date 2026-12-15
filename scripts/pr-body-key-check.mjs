#!/usr/bin/env node
// PR 제목의 Jira 키와 본문의 Jira 키가 어긋나는지 알려주는 안내 검사 (RPL-403).
// 배경: 같은 Jira 키를 쓰는 Writer 두 명이 같은 임시 파일에 PR 본문을 써서 다른 PR 내용이 등록된 사고가 있었다.
// 경고만 하고 막지 않는다: 경고가 있어도 종료 코드 0. 인자 오류(필수 인자 누락·본문 파일 없음)만 2.
// 본문 파일 경로가 아니라 본문 내용을 대조하므로, 등록 직후 `gh pr view --json body`로 얻은 본문도 같은 방식으로 검사할 수 있다.
// 한계: 키 형식만 본다(예: RPL-403). 본문이 다른 PR을 설명하면서 키를 참조하는 정상 사례는 "본문에만 있는 키" 안내로만 나온다.
import fs from "node:fs";
import { fileURLToPath } from "node:url";

// Jira 키 형식: 대문자 프로젝트 키 2~10자 + 하이픈 + 숫자. 소문자·공백 붙은 형태는 잡지 않는다.
const JIRA_KEY = /\b[A-Z][A-Z0-9]{1,9}-\d+\b/g;

export function extractKeys(text) {
  const found = (text ?? "").match(JIRA_KEY) ?? [];
  return [...new Set(found)];
}

// 반환: 경고 문자열 배열. 빈 배열이면 불일치 없음.
// RPL-392: optional branch. A branch key that differs from the title key, or a body whose first key is not the primary key
// (title, else branch), is warned too. Still advisory: the exit code stays 0.
export function checkPrBodyKeys({ title, body, branch }) {
  const warnings = checkTitleBodyKeys({ title, body });
  const branchKeys = extractKeys(branch);
  const titleKeys = extractKeys(title);
  const bodyKeys = extractKeys(body);
  if (branchKeys.length && titleKeys.length && branchKeys[0] !== titleKeys[0]) {
    warnings.push(`브랜치 키 ${branchKeys[0]} 과(와) 제목 키 ${titleKeys[0]} 이(가) 다르다. 의도한 작업인지 확인한다.`);
  }
  const primary = titleKeys[0] ?? branchKeys[0];
  // The first-key rule only adds a warning when the primary key is in the body; a missing primary is already reported above.
  if (primary && bodyKeys.length && bodyKeys[0] !== primary && bodyKeys.includes(primary)) {
    warnings.push(`본문 첫 키 ${bodyKeys[0]} 이(가) 기준 키 ${primary} 과(와) 다르다. 본문 첫 줄에 기준 키를 둔다.`);
  }
  return warnings;
}

function checkTitleBodyKeys({ title, body }) {
  const titleKeys = extractKeys(title);
  const bodyKeys = extractKeys(body);
  const warnings = [];

  if (titleKeys.length === 0 && bodyKeys.length === 0) return warnings;

  if (titleKeys.length === 0) {
    warnings.push(`제목에 Jira 키가 없는데 본문에는 ${bodyKeys.join(", ")} 이(가) 있다. 제목에 키를 넣거나 본문을 확인한다.`);
    return warnings;
  }

  if (bodyKeys.length === 0) {
    warnings.push(`제목 키 ${titleKeys.join(", ")} 이(가) 본문에 없다. 본문에 Jira 키를 넣는다.`);
    return warnings;
  }

  const primary = titleKeys[0];
  if (!bodyKeys.includes(primary)) {
    warnings.push(`제목 키 ${primary} 이(가) 본문에 없고, 본문 키는 ${bodyKeys.join(", ")} 이다. 다른 PR의 본문이 등록됐는지 확인한다.`);
  }

  const extra = bodyKeys.filter(key => !titleKeys.includes(key));
  if (extra.length > 0) {
    warnings.push(`본문에만 있는 키: ${extra.join(", ")}. 의도한 참조인지 확인한다(정상 참조면 무시).`);
  }

  return warnings;
}

function parseArgs(argv) {
  const args = { title: undefined, bodyFile: undefined, branch: undefined };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--title") args.title = argv[++i];
    else if (argv[i] === "--body-file") args.bodyFile = argv[++i];
    else if (argv[i] === "--branch") args.branch = argv[++i];
    else return { error: `알 수 없는 인자: ${argv[i]}` };
  }
  if (args.title === undefined || args.bodyFile === undefined) {
    return { error: "사용법: node scripts/pr-body-key-check.mjs --title <제목> --body-file <본문 파일>" };
  }
  return args;
}

function main(argv) {
  const args = parseArgs(argv);
  if (args.error) {
    process.stderr.write(`${args.error}\n`);
    return 2;
  }
  let body;
  try {
    body = fs.readFileSync(args.bodyFile, "utf8");
  } catch (err) {
    process.stderr.write(`본문 파일을 읽을 수 없다: ${args.bodyFile} (${err.code ?? "오류"})\n`);
    return 2;
  }
  const warnings = checkPrBodyKeys({ title: args.title, body, branch: args.branch });
  if (warnings.length === 0) {
    process.stdout.write("PR 제목·본문 Jira 키 일치 (경고 없음)\n");
  } else {
    for (const w of warnings) process.stdout.write(`경고(advisory): ${w}\n`);
  }
  // 안내 전용: 경고가 있어도 실패로 만들지 않는다.
  return 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === fs.realpathSync(process.argv[1])) {
  process.exitCode = main(process.argv.slice(2));
}
