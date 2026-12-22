// RPL-215: 착수 전 중복 작업 조회(duplicate-work-search) 테스트. 네트워크 없이 gh·git 응답을 주입한다.
import assert from "node:assert/strict";
import fs from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { formatReport, searchDuplicateWork } from "./duplicate-work-search.mjs";

const repo = "acme/app";
const pr = (number, title, head, extra = {}) => ({ number, title, head, headRepo: repo, body: "", ...extra });
const SHA = "a".repeat(40);

// 응답을 바꿔 끼우는 가짜 실행기. null 은 명령 실패를 뜻한다.
const runner = ({ prs = [], log = "", remote = SHA, origin = `https://github.com/${repo}.git`, shallow = "false" } = {}) => (cmd, args) => {
  const line = args.join(" ");
  if (cmd === "gh") {
    assert.match(line, /--paginate/, "must read every page");
    assert.match(line, /state=open/, "closed PRs must not be read");
    return prs === null ? null : prs.map((p) => JSON.stringify(p)).join("\n");
  }
  if (line.includes("remote get-url")) return origin;
  if (line.includes("ls-remote")) return remote === null ? null : `${remote}\trefs/heads/dev`;
  if (line.includes("rev-parse --is-shallow")) return shallow;
  if (line.includes("rev-parse")) return SHA;
  // 실제 git 처럼 대소문자 무시 옵션이 없으면 소문자 키 커밋을 돌려주지 않는다.
  if (line.includes("log")) return args.includes("--regexp-ignore-case") ? log : log.split("\n").filter((l) => l.includes("RPL-215")).join("\n");
  throw new Error(`unexpected command: ${cmd} ${line}`);
};
const report = (opts, branch = "feat/RPL-215-mine") =>
  formatReport(searchDuplicateWork({ key: "RPL-215", repo, base: "dev", branch, run: runner(opts) }));

// 1. 같은 키의 열린 PR(제목 또는 브랜치)은 경고한다. 비슷한 번호와 자기 PR은 세지 않는다.
{
  const text = report({
    prs: [
      pr(228, "feat: RPL-215 same work", "feat/other"),
      pr(229, "no key", "claude/rpl-215-lower"),
      pr(230, "RPL-21 and RPL-2150 and XRPL-215", "fix/RPL-21-x"),
      pr(231, "RPL-215 mine", "feat/RPL-215-mine"),
      pr(232, "other", "fix/x", { body: "관련: RPL-215" }),
      pr(233, "RPL-215 fork", "feat/RPL-215-mine", { headRepo: "someone/app" }),
    ],
  });
  for (const n of [228, 229, 233]) assert.match(text, new RegExp(`경고.*#${n} `), `#${n} must be warned`);
  for (const n of [230, 231, 232]) assert.doesNotMatch(text, new RegExp(`경고.*#${n} `), `#${n} must not be warned`);
  assert.match(text, /참고.*#232 /, "body-only mention is a note");
  assert.match(text, /^현재 브랜치의 PR #231\(제외\)$/mu, "own PR is left out, but said so");
  assert.doesNotMatch(report(), /현재 브랜치의 PR/);
  assert.match(text, /목적 확인.*#230 /, "other open PRs are listed for a human purpose check");
}

// 2. base에 이미 들어간 커밋. 비슷한 번호는 세지 않는다.
{
  const text = report({ log: "abc1234\tfeat: RPL-215 done\ndef5678\tfix: RPL-2150 other" });
  assert.match(text, /경고.*abc1234/);
  assert.doesNotMatch(text, /def5678/);
  assert.match(report({ log: "fed4321\tfix: rpl-215 lower" }), /경고.*fed4321/, "lowercase key in a commit title");
}

// 3. 모두 읽었고 없을 때만 "없음"이다.
assert.match(report(), /열린 PR: 같은 키 없음/);
assert.match(report(), /base 커밋: 같은 키 없음/);

// 4. 조회 실패·오래된 로컬 base·다른 저장소·얕은 복제는 "없음"이 아니라 "확인 못 함"이다.
assert.match(report({ prs: null }), /열린 PR: 확인 못 함/);
assert.doesNotMatch(report({ prs: null }), /열린 PR: 같은 키 없음/);
for (const bad of [{ remote: null }, { remote: "b".repeat(40) }, { origin: "https://github.com/acme/other.git" }, { shallow: "true" }]) {
  const text = report(bad);
  assert.match(text, /base 커밋: 확인 못 함/, JSON.stringify(bad));
  assert.doesNotMatch(text, /base 커밋: 같은 키 없음/);
}

// 5. CLI: 조회가 실패해도 막지 않는다(종료 코드 0). 잘못된 인자만 2.
{
  const script = fileURLToPath(new URL("./duplicate-work-search.mjs", import.meta.url));
  const cli = (...args) => spawnSync(process.execPath, [script, ...args], { encoding: "utf8", env: { PATH: "/nonexistent" } });
  const failed = cli("--key", "RPL-215", "--repo", repo, "--base", "dev");
  assert.equal(failed.status, 0);
  assert.match(failed.stdout, /열린 PR: 확인 못 함/);
  assert.equal(cli("--key", "rpl215", "--repo", repo, "--base", "dev").status, 2);
  assert.equal(cli("--key", "RPL-215").status, 2);
}

// 6. 착수 전 절차가 이 조회를 실제로 부른다.
{
  const skill = fs.readFileSync(new URL("../skills/work-assignment/SKILL.md", import.meta.url), "utf8");
  assert.match(skill, /scripts\/duplicate-work-search\.mjs --key/);
  assert.match(skill, /^중복: /mu, "the assignment record must carry the result");
}

console.log("test-duplicate-work-search: PASS");
