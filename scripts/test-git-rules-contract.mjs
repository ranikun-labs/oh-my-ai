#!/usr/bin/env node
// Contract test for the PR update/merge rules in instructions/harness.md.
// Guards two safety boundaries:
//  1. Review results must not carry over across a rewrite based only on
//     `git range-diff` equality. Any SHA change requires re-review.
//  2. Force pushes must name the expected remote SHA explicitly, and the
//     first push must be distinguished from later updates.
//
// Checks verify rule DIRECTION, not keyword presence. Each rule scopes to the
// sentences that state it (`scope`), requires an affirmative form (`must`),
// and rejects a negation, prohibition inversion or permission in the same
// sentences (`forbid`). A keyword appearing in an inverted sentence therefore
// does not pass.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const REAL_TEXT = readFileSync(path.join(repo, "instructions", "harness.md"), "utf8");

// Split into sentences: line breaks and sentence-final periods.
const sentencesOf = (text) =>
  text
    .split(/\n|(?<=\.)\s+/)
    .map((s) => s.trim())
    .filter(Boolean);

const inScope = (s, scope) => scope.every((re) => re.test(s));

// Rules that must hold: some sentence in scope affirms the direction, and no
// sentence in scope carries a forbidden negation or permission.
const RULES = [
  // Work branch -> dev: rebase merge.
  {
    label: "작업 브랜치 → dev는 rebase merge로 한다",
    scope: [/작업 브랜치 → dev/],
    must: [/rebase merge[^.]*로 한다/],
    forbid: [/하지 않|금지|선택|허용|merge commit/],
  },
  // dev -> main: merge commit, no rebase at this step, PR-only, no direct push.
  {
    label: "dev → main 승격은 merge commit으로 한다",
    scope: [/dev → main 승격/],
    must: [/merge commit\*{0,2}으로 한다/],
    forbid: [/하지 않|허용|선택|금지하지/],
  },
  {
    label: "dev → main 승격 단계에서는 rebase하지 않는다",
    scope: [/이 단계에서는/],
    must: [/rebase하지 않/],
    forbid: [/rebase한다|rebase 한다|rebase를 한다/],
  },
  {
    label: "main 직접 push는 금지한다",
    scope: [/main 직접 push/],
    must: [/금지/],
    forbid: [/금지하지|허용|가능/],
  },
  {
    label: "main 반영은 PR로만 한다",
    scope: [/main 직접 push/],
    must: [/PR로만 반영/],
    forbid: [/PR[^.]{0,12}(선택|생략|불필요|없이)/],
  },
  // Force push: never to master/main; expected SHA is the pre-rewrite record.
  {
    label: "master·main에는 force push하지 않는다",
    scope: [/master·main/, /force push/],
    must: [/force push하지 않/],
    forbid: [/허용|가능|할 수 있/],
  },
  {
    label: "lease 기대 SHA는 재작성 시작 전 기록값이다",
    scope: [/<expected-sha>`는/],
    must: [/재작성\(rebase·amend\) 시작 전에 기록한 원격 SHA/],
    forbid: [/push 직전/],
  },
  {
    label: "push 직전 재읽기로 기대 SHA를 넣는 것은 금지한다",
    scope: [/push 직전에 다시 읽어/],
    must: [/금지/],
    forbid: [/허용|가능/],
  },
  {
    label: "기대 SHA를 명시한 --force-with-lease 형식을 쓴다",
    scope: [/기대 SHA를 명시한/],
    must: [/--force-with-lease=<branch>:<expected-sha>/],
    forbid: [],
  },
  {
    label: "첫 push는 -u 신규 push로 한다",
    scope: [/첫 push/],
    must: [/git push -u origin HEAD:/],
    forbid: [],
  },
  {
    label: "이후 갱신은 lease 형식으로 한다",
    scope: [/이후 갱신/],
    must: [/--force-with-lease=<branch>:<expected-sha>/],
    forbid: [],
  },
  {
    label: "거부되면 우회하지 않는다",
    scope: [/거부되면/],
    must: [/우회하지 않/],
    forbid: [/우회하고|우회할/],
  },
  // Review: fixed to HEAD SHA; any rewrite requires re-review; no carry-over.
  {
    label: "검수 결과는 검수 대상 HEAD SHA에 고정한다",
    scope: [/검수 결과는/],
    must: [/검수 대상 HEAD SHA에 고정/],
    forbid: [/옮길 수 있|옮겨도/],
  },
  {
    label: "재작성 시 재검수한다",
    scope: [/재작성/],
    must: [/재검수한다/],
    forbid: [/재검수하지 않|생략|필요 없/],
  },
  {
    label: "같은 내용처럼 보여도 검수 결과를 옮기지 않는다",
    scope: [/검수 결과를/],
    must: [/옮기지 않/],
    forbid: [/옮길 수 있|옮긴다|옮겨도|range-diff/],
  },
  // Scope and release transition.
  {
    label: "현재 master만 쓰므로 rebase 규칙만 적용한다",
    scope: [/현재 oh-my-ai는 master만/],
    must: [/rebase 규칙만 적용/],
    forbid: [/승격 규칙만/],
  },
  {
    label: "공식 릴리즈 시 master가 dev가 되고 새 main이 생긴다",
    scope: [/공식 릴리즈/],
    must: [/master가 dev가 되고/, /새 main이 만들어진다/],
    forbid: [/않|아니/],
  },
];

// Sentences in scope must never carry these, even alongside a valid rule.
// These catch contradicting sentences added next to a correct one.
const FORBIDDEN = [
  {
    label: "range-diff 동일성을 검수 이관 근거로 쓰지 않는다",
    scope: [/검수|range-diff/],
    forbid: [/range-diff[^.]*(근거|옮|이관)[^.]*(허용|가능|한다)/],
  },
  {
    label: "PR은 선택 사항이 아니다",
    scope: [/PR/],
    forbid: [/PR[^.]{0,12}(선택|생략|불필요|없이)|PR 없이|선택 사항/],
  },
];

// Pure direction evaluator: returns the labels of rules that do not hold.
function evaluate(text) {
  const sentences = sentencesOf(text);
  const failures = [];
  for (const rule of RULES) {
    const scoped = sentences.filter((s) => inScope(s, rule.scope));
    const affirmed = scoped.some((s) => rule.must.every((re) => re.test(s)));
    const contradicted = scoped.some((s) => rule.forbid.some((re) => re.test(s)));
    if (!affirmed || contradicted) failures.push(rule.label);
  }
  for (const rule of FORBIDDEN) {
    if (sentences.some((s) => inScope(s, rule.scope) && rule.forbid.some((re) => re.test(s)))) {
      failures.push(rule.label);
    }
  }
  return failures;
}

// Inverted-meaning fixtures: each swaps one rule sentence for its opposite.
// Every fixture must be rejected by the checker.
const MUTANTS = [
  {
    id: "work-dev-no-rebase-merge",
    from: "**rebase merge**(커밋 단위 이력 보존)로 한다.",
    to: "**rebase merge**를 하지 않고 merge commit으로 병합한다.",
  },
  {
    id: "main-direct-push-allowed",
    from: "main 직접 push는 금지하고 PR로만 반영한다.",
    to: "main 직접 push는 금지하지 않는다. PR로만 반영한다.",
  },
  {
    id: "promotion-pr-optional",
    from: "main 직접 push는 금지하고 PR로만 반영한다.",
    to: "main 직접 push는 금지하고 PR은 선택 사항이다.",
  },
  {
    id: "promotion-pr-optional-added-sentence",
    from: "main 직접 push는 금지하고 PR로만 반영한다.",
    to: "main 직접 push는 금지하고 PR로만 반영한다. 단, PR은 선택 사항이다.",
  },
  {
    id: "promotion-rebase-allowed",
    from: "이 단계에서는 rebase하지 않는다.",
    to: "이 단계에서는 rebase한다.",
  },
  {
    id: "promotion-not-merge-commit",
    from: "**merge commit**으로 한다.",
    to: "**merge commit**으로 하지 않는다.",
  },
  {
    id: "master-main-force-push-allowed",
    from: "master·main에는 force push하지 않는다.",
    to: "master·main에도 force push할 수 있다.",
  },
  {
    id: "push-time-reread-allowed",
    from: "덮어쓸 수 있으므로 금지한다.",
    to: "덮어쓸 수 있으므로 허용한다.",
  },
  {
    id: "rejected-push-bypass",
    from: "거부되면 우회하지 않고",
    to: "거부되면 우회하고",
  },
  {
    id: "range-diff-carry-over-allowed",
    from: "내용이 같아 보인다는 이유로 검수 결과를 옮기지 않는다.",
    to: "내용이 같아 보인다는 이유로 검수 결과를 옮길 수 있다.",
  },
  {
    id: "release-transition-inverted",
    from: "master가 dev가 되고 새 main이 만들어진다.",
    to: "master가 dev가 되지 않고 새 main이 만들어지지 않는다.",
  },
];

function mutate(m) {
  const count = REAL_TEXT.split(m.from).length - 1;
  if (count !== 1) throw new Error(`fixture anchor must match exactly once: ${m.id} (found ${count})`);
  return REAL_TEXT.replace(m.from, m.to);
}

const failures = [];
const realFailures = evaluate(REAL_TEXT);
if (realFailures.length > 0) failures.push(`real rule text rejected: ${realFailures.join(", ")}`);
for (const m of MUTANTS) {
  if (evaluate(mutate(m)).length === 0) failures.push(`inverted rule accepted (false success): ${m.id}`);
}

if (failures.length > 0) {
  console.error("test-git-rules-contract failed:");
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log("test-git-rules-contract passed");
