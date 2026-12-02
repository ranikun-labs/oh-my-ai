#!/usr/bin/env node
// Contract test for the PR update/merge rules in instructions/harness.md.
// Guards two safety boundaries:
//  1. Review results must not carry over across a rewrite based only on
//     `git range-diff` equality. Any SHA change requires re-review.
//  2. Force pushes must name the expected remote SHA explicitly, and the
//     first push must be distinguished from later updates.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const text = readFileSync(path.join(repo, "instructions", "harness.md"), "utf8");

const failures = [];
const check = (label, ok) => {
  if (!ok) failures.push(label);
};

// Rule 1: range-diff equality must not be a carry-over basis for review.
check("range-diff carry-over rule removed", !text.includes("range-diff"));
check("fixed-HEAD review contract present", text.includes("검수 결과는 검수 대상 HEAD SHA에 고정"));
check("any rewrite requires re-review", /재작성[^\n]*재검수/.test(text));

// Rule 2: explicit expected SHA in force-with-lease, first push vs update split.
check(
  "bare --force-with-lease without expected SHA is absent",
  !text.includes("`git push --force-with-lease origin <자기 브랜치>`"),
);
check(
  "explicit expected-sha force-with-lease form present",
  text.includes("--force-with-lease=<branch>:<expected-sha>"),
);
check("first push rule present", text.includes("첫 push"));
check("later update rule present", text.includes("이후 갱신"));

// Rule 3: the expected SHA must be the remote SHA observed BEFORE the rewrite
// starts. Reading it again right before push can adopt a commit another
// session pushed in the meantime, and the lease would then overwrite it.
check("push-time re-read rule removed", !text.includes("push 직전 확인한 원격 SHA"));
check("pre-rewrite recorded SHA rule present", text.includes("재작성(rebase·amend) 시작 전에 기록한 원격 SHA"));

// Rule 4: promotion paths differ by stage. Work branch -> dev integrates with
// rebase merge; dev -> main promotion uses a merge commit (no rebase) so the
// SHAs recorded in review/apply records stay valid. main is reached by PR only.
const lines = text.split("\n");
const findLine = (...needles) => lines.find((l) => needles.every((n) => l.includes(n))) ?? "";

check("work→dev rebase merge rule present", findLine("작업 브랜치 → dev", "rebase merge") !== "");

const promotionLine = findLine("dev → main", "merge commit");
check("dev→main merge commit rule present", promotionLine !== "");
check("dev→main has no rebase at promotion step", promotionLine.includes("rebase") && promotionLine.includes("하지 않"));
check("dev→main is PR-only", promotionLine.includes("PR"));
check("main direct push is forbidden", findLine("main", "직접", "push", "금지") !== "");

// Rule 5: current scope (master only) and the release transition are both stated.
check("current master-only scope stated", text.includes("master만 사용") && text.includes("rebase 규칙만 적용"));
check("release transition (master becomes dev, new main) stated", text.includes("master가 dev") && text.includes("새 main"));

if (failures.length > 0) {
  console.error("test-git-rules-contract failed:");
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log("test-git-rules-contract passed");
