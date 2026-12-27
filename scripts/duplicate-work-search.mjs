#!/usr/bin/env node
// 착수 전에 같은 Jira 키의 열린 PR과 base에 이미 들어간 커밋을 찾아 알린다 (RPL-215).
// 읽기 전용 안내다: 중복이 있거나 조회에 실패해도 종료 코드 0, 인자 오류만 2.
// 목적이 비슷한지는 추정하지 않는다. 키가 다른 열린 PR은 제목만 나열해 사람이 판단하게 한다.
import fs from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const KEY = /^[A-Z][A-Z0-9]{1,9}-\d+$/u;
const REPO = /^[\w.-]+\/[\w.-]+$/u;
const BASE = /^\w[\w./-]*$/u;
const USAGE = "사용법: node scripts/duplicate-work-search.mjs --key RPL-1 --repo <owner/repo> --base <통합 브랜치> (대상 저장소 디렉터리에서 실행)";

// 실패는 null 로 돌려 "결과 없음"(빈 문자열)과 구분한다.
function runCommand(cmd, args) {
  const r = spawnSync(cmd, args, { encoding: "utf8", timeout: 60_000, maxBuffer: 64 * 1024 * 1024 });
  return r.status === 0 ? r.stdout.trim() : null;
}

const lines = (text) => text.split("\n").filter(Boolean);

function searchPulls({ hasKey, repo, branch, run }) {
  const out = run("gh", ["api", "--paginate", `repos/${repo}/pulls?state=open&per_page=100`,
    "--jq", ".[] | {number, title, body, head: .head.ref, headRepo: .head.repo.full_name}"]);
  if (out === null) return { unknown: "GitHub 조회 실패" };
  let pulls;
  try {
    pulls = lines(out).map((l) => JSON.parse(l));
  } catch {
    return { unknown: "GitHub 응답을 읽을 수 없음" };
  }
  const result = { own: [], same: [], mentioned: [], others: [] };
  for (const p of pulls) {
    if (branch && p.head === branch && p.headRepo === repo) result.own.push(p); // 중복은 아니지만 이미 열려 있음을 알린다
    else if (hasKey(p.title) || hasKey(p.head)) result.same.push(p);
    else if (hasKey(p.body)) result.mentioned.push(p);
    else result.others.push(p);
  }
  return result;
}

function searchCommits({ key, hasKey, repo, base, run }) {
  const origin = run("git", ["remote", "get-url", "origin"])?.replace(/\.git$/u, "").toLowerCase() ?? "";
  if (!["/", ":"].some((sep) => origin.endsWith(sep + repo.toLowerCase()))) {
    return { unknown: `현재 디렉터리의 origin이 ${repo} 이(가) 아님` };
  }
  // 오래된 로컬 사본을 보고 "없음"이라 하지 않도록 원격의 현재 끝과 대조한다.
  const remote = run("git", ["ls-remote", "origin", `refs/heads/${base}`])?.split(/\s/u)[0];
  if (!remote) return { unknown: `원격 ${base} 조회 실패` };
  if (run("git", ["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${base}`]) !== remote) {
    return { unknown: `로컬 origin/${base} 이(가) 최신이 아님. git fetch origin 후 다시 실행` };
  }
  const out = run("git", ["log", remote, "--fixed-strings", "--regexp-ignore-case", `--grep=${key}`, "--format=%h%x09%s"]);
  if (out === null) return { unknown: "커밋 조회 실패" };
  // 제목에 키가 있는 커밋만 센다. 본문 언급은 다른 작업의 참조인 경우가 많다.
  const same = lines(out).filter((l) => hasKey(l.slice(l.indexOf("\t") + 1)));
  if (run("git", ["rev-parse", "--is-shallow-repository"]) !== "false") return { same, unknown: "얕은 복제라 전체 이력을 볼 수 없음" };
  return { same };
}

export function searchDuplicateWork({ key, repo, base, branch, run = runCommand }) {
  // 앞뒤에 글자·숫자가 붙으면 다른 키다(RPL-21, RPL-2150). 브랜치는 소문자로도 쓰므로 대소문자는 구분하지 않는다.
  const exact = new RegExp(`(?<![A-Za-z0-9])${key}(?![A-Za-z0-9])`, "iu");
  const hasKey = (text) => exact.test(text ?? "");
  return { key, base, pulls: searchPulls({ hasKey, repo, branch, run }), commits: searchCommits({ key, hasKey, repo, base, run }) };
}

export function formatReport({ key, base, pulls, commits }) {
  const show = (p) => `#${p.number} ${p.title} (${p.head})`;
  const out = [];
  if (pulls.unknown) out.push(`열린 PR: 확인 못 함 — ${pulls.unknown}`);
  else {
    if (!pulls.same.length) out.push("열린 PR: 같은 키 없음");
    for (const p of pulls.own) out.push(`현재 브랜치의 PR #${p.number}(제외)`);
    for (const p of pulls.same) out.push(`경고(중복 가능): ${key} 열린 PR ${show(p)}`);
    for (const p of pulls.mentioned) out.push(`참고(본문에서만 언급): ${show(p)}`);
    for (const p of pulls.others) out.push(`목적 확인(키 다름): ${show(p)}`);
  }
  for (const c of commits.same ?? []) out.push(`경고(이미 반영됐을 수 있음): ${key} ${base} 커밋 ${c.replace("\t", " ")}`);
  if (commits.unknown) out.push(`base 커밋: 확인 못 함 — ${commits.unknown}`);
  else if (!commits.same.length) out.push("base 커밋: 같은 키 없음");
  return out.join("\n");
}

function main(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 2) args[argv[i]] = argv[i + 1];
  const { "--key": key, "--repo": repo, "--base": base, ...rest } = args;
  if (Object.keys(rest).length || !KEY.test(key ?? "") || !REPO.test(repo ?? "") || !BASE.test(base ?? "")) {
    process.stderr.write(`${USAGE}\n`);
    return 2;
  }
  const branch = runCommand("git", ["branch", "--show-current"]);
  process.stdout.write(`${formatReport(searchDuplicateWork({ key, repo, base, branch }))}\n`);
  return 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === fs.realpathSync(process.argv[1])) {
  process.exitCode = main(process.argv.slice(2));
}
