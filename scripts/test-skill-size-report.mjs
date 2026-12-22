#!/usr/bin/env node
// scripts/skill-size-report.mjs 와 scripts/lib/skill-size-report.mjs 의 테스트.
// 임시 폴더에 합성 Skill·사용 로그를 만들어 검사한다. 실제 ~/.local 로그는 읽지 않는다.
// 확인: 크기·description·본문·딸린 파일, 절(펜스 제외), 중복(접두어 합치기 포함), 기록 0건 표시,
// 깨진 로그 줄, 미래 시각, 종료 코드(0/1/2), 실행 전후 해시 동일(읽기 전용), 삭제·보관 문구 없음.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  PARAGRAPH_MIN_CHARS,
  bytesOf,
  collectReport,
  parseDescription,
  paragraphsOf,
  readUsageLogs,
  renderMarkdown,
  sectionsOf,
  splitFrontmatter,
} from "./lib/skill-size-report.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cli = path.join(repoRoot, "scripts", "skill-size-report.mjs");
const NOW = "2026-12-22T00:00:00.000Z";
const NOW_MS = Date.parse(NOW);
const DAY = 86400000;
const iso = (offsetDays) => new Date(NOW_MS + offsetDays * DAY).toISOString();

const work = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "skill-size-report-")));
let failed = 0;
function test(name, fn) {
  try {
    fn();
    process.stdout.write(`PASS ${name}\n`);
  } catch (e) {
    failed++;
    process.stdout.write(`FAIL ${name}\n${e.stack}\n`);
  }
}

// 공유 문단 P(완전 동일), Q(대소문자·공백만 다름). 80자 이상이어야 비교 대상이다.
const P = "이 문단은 Skill 두 곳과 원칙 문서에 똑같이 실려 있는 중복 지침이다. 고치면 세 곳을 모두 맞춰야 하며, 한 곳만 고치면 나머지와 어긋난다.";
const Q = "쿼리 문단은 대소문자와 공백만 다르게 적혀 있어도 정규화 후 같은 내용으로 잡혀야 한다. 이 문장은 길이를 채우려고 한 번 더 쓰며, 비교 기준 길이를 넘도록 충분히 길게 둔다.";
const Qvariant = "  쿼리   문단은 대소문자와 공백만 다르게 적혀 있어도 정규화 후 같은 내용으로 잡혀야 한다. 이 문장은 길이를 채우려고 한 번 더 쓰며, 비교 기준 길이를 넘도록 충분히 길게 둔다.  ";
// 픽스처가 비교 기준(80자) 이상인지 먼저 확인한다. 아니면 중복 테스트가 의미 없이 통과할 수 있다.
for (const [name, s] of [["P", P], ["Q", Q]]) {
  if (s.replace(/\s+/g, " ").trim().length < PARAGRAPH_MIN_CHARS) throw new Error(`픽스처 ${name} 이 비교 기준보다 짧다`);
}

function writeFile(rel, text) {
  const full = path.join(work, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, text, "utf8");
  return full;
}

const alphaText = [
  "---",
  "name: alpha",
  "description: >",
  "  첫 줄입니다.",
  "  둘째 줄입니다.",
  "---",
  "# alpha",
  "",
  "## 큰 절 A",
  "",
  "A 본문 ".repeat(40),
  "",
  P,
  "",
  "## 작은 절",
  "",
  "작은 본문",
  "",
  "```",
  "## 펜스 안 제목은 절이 아니다",
  "```",
  "",
  Q,
  "",
].join("\n");
writeFile("skills/alpha/SKILL.md", alphaText);

const betaText = [
  "---",
  "name: beta",
  'description: "beta 설명"',
  "---",
  "# beta",
  "",
  "## 유일한 절",
  "",
  `${Qvariant}`,
  "",
  P,
  "",
  "호출 기록: \"$HOME/.local/bin/harness-event\" emit skill-start --skill beta --runtime claude",
  "",
].join("\n");
writeFile("skills/beta/SKILL.md", betaText);
writeFile("skills/beta/references/ref.md", "x".repeat(500));

writeFile("skills/gamma/SKILL.md", ["---", "name: gamma", "description: 기록 없는 Skill", "---", "# gamma", "", "짧다.", ""].join("\n"));
// 한글 이름 Skill: harness-event 형식 검사에 막히는 경우
writeFile("skills/한글스킬/SKILL.md", ["---", "name: 한글스킬", "description: 한글 이름", "---", "# 한글", ""].join("\n"));

writeFile("instructions/harness.md", ["# 원칙", "", P, "", "다른 원칙 문단은 이것 하나뿐이다. 길이만 채운다. 충분히 길게 쓴다 여기까지."].join("\n"));

// 사용 로그: 접두어 합치기, 깨진 줄 2, 미래 1, 이름 없는 기록 1
const logLines = [
  { v: 1, timestamp: iso(-1), event: "skill_start", skill: "oh-my-ai:alpha", runtime: "claude" },
  { v: 1, timestamp: iso(-2), event: "skill_start", skill: "alpha", runtime: "codex" },
  { v: 1, timestamp: iso(-2), event: "skill_start", skill: "beta", runtime: "claude" },
  { v: 1, timestamp: iso(-3), event: "skill_start", skill: "oh-my-ai:beta", runtime: "claude" },
  { v: 1, timestamp: iso(-100), event: "skill_start", skill: "ghost", runtime: "claude" },
  { v: 1, timestamp: iso(1), event: "skill_start", skill: "beta", runtime: "claude" },
  { v: 1, timestamp: iso(-1), event: "other_event", skill: "alpha" },
];
const logText = logLines.map((r) => JSON.stringify(r)).join("\n") + "\n" + "{깨진 줄\n" + JSON.stringify({ event: "skill_start", timestamp: "not-a-date", skill: "beta" }) + "\n";
const logPath = path.join(work, "usage", "harness-usage.log");
fs.mkdirSync(path.dirname(logPath), { recursive: true });
fs.writeFileSync(logPath, logText, "utf8");
// 깨진 줄만 있는 로그도 해시 기준 전에 만든다(실행 전후 비교에서 픽스처 생성이 섞이지 않게)
const brokenLogPath = path.join(work, "broken.log");
fs.writeFileSync(brokenLogPath, "{\n[1,2]\n\"str\"\n", "utf8");

function hashTree(dir) {
  const out = [];
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(d, e.name);
      const rel = path.relative(dir, full);
      if (e.isDirectory()) {
        out.push(`D ${rel}`);
        walk(full);
      } else {
        out.push(`F ${rel} ${crypto.createHash("sha256").update(fs.readFileSync(full)).digest("hex")}`);
      }
    }
  };
  walk(dir);
  return out.join("\n");
}

const before = hashTree(work);
const report = collectReport({ repoRoot: work, usagePaths: [logPath], nowMs: NOW_MS, oversizeBytes: 100 });
const byName = Object.fromEntries(report.skills.map((s) => [s.name, s]));

test("Skill별 SKILL.md 바이트·줄 수가 실제 파일과 같다", () => {
  assert.equal(byName.alpha.skillBytes, bytesOf(alphaText));
  assert.equal(byName.alpha.skillLines, alphaText.split("\n").length - 1);
});

test("frontmatter description 길이(접힌 형식)와 본문 바이트", () => {
  assert.equal(byName.alpha.descriptionBytes, bytesOf("첫 줄입니다. 둘째 줄입니다."));
  assert.equal(byName.beta.descriptionBytes, bytesOf("beta 설명"));
  const body = alphaText.slice(alphaText.indexOf("\n---\n") + 5);
  assert.equal(byName.alpha.bodyBytes, bytesOf(body));
  assert.equal(byName.alpha.frontmatterBytes, bytesOf(alphaText.slice(4, alphaText.indexOf("\n---\n"))));
});

test("딸린 파일 바이트와 개수 (SKILL.md 제외)", () => {
  assert.equal(byName.beta.refBytes, 500);
  assert.equal(byName.beta.refFiles, 1);
  assert.equal(byName.alpha.refBytes, 0);
});

test("절 계산: ## 단위, 펜스 안 제목 제외, 큰 절이 먼저", () => {
  const titles = byName.alpha.sections.map((s) => s.title);
  assert.deepEqual(titles, ["큰 절 A", "작은 절"]);
  assert.equal(titles.includes("펜스 안 제목은 절이 아니다"), false);
  assert.ok(byName.alpha.sections[0].bytes > byName.alpha.sections[1].bytes);
});

test("절 계산 단위 함수: 머리말은 별도 이름", () => {
  const secs = sectionsOf(["머리", "## 가", "내용"], 1);
  assert.deepEqual(secs.map((s) => s.title), ["(머리말)", "가"]);
});

test("중복: 완전 동일 문단 P가 3곳(alpha, beta, harness)에서 잡히고 겹친 바이트는 첫 위치 제외 합", () => {
  const g = report.duplicates.top.find((d) => d.preview.startsWith("이 문단은"));
  assert.ok(g, "P 묶음이 있어야 한다");
  assert.equal(g.occurrences.length, 3);
  assert.equal(g.overlapBytes, 2 * bytesOf(P));
  assert.ok(g.sources.includes("instructions/harness.md"));
});

test("중복: 대소문자·공백만 다른 문단 Q도 정규화 후 같은 묶음 (alpha와 beta)", () => {
  const g = report.duplicates.top.find((d) => d.preview.startsWith("쿼리 문단"));
  assert.ok(g, "Q 묶음이 있어야 한다");
  assert.deepEqual([...g.sources].sort(), ["alpha", "beta"]);
  assert.equal(g.overlapBytes, bytesOf(Qvariant));
});

test("중복: 짧은 문단과 펜스 안 줄은 비교에서 제외", () => {
  const ps = paragraphsOf(["짧다", "", "```", "x".repeat(200), "```"], 1);
  assert.equal(ps.length, 0);
});

test("사용 기록: 접두어 oh-my-ai: 합치기, 런타임별 횟수, 깨진 줄·이름 없는 기록 분리", () => {
  assert.equal(report.usage.perSkill.alpha.total, 2);
  assert.deepEqual(report.usage.perSkill.alpha.runtimes, { claude: 1, codex: 1 });
  assert.equal(report.usage.perSkill.beta.total, 2);
  assert.equal(report.usage.badLines, 2);
  assert.equal(report.usage.futureSkipped, 1);
  assert.deepEqual(report.usage.unmatched, [{ name: "ghost", count: 1 }]);
});

test("사용 기록: 참고 14일 횟수는 기간 안 기록만 센다", () => {
  assert.equal(report.usage.perSkill.alpha.windows[14], 2);
  assert.equal(report.usage.perSkill.beta.windows[14], 2);
});

test("기록 0건은 '기록 없음'으로 표시되고 '미사용' 판정이 없다", () => {
  assert.equal(report.usage.perSkill.gamma.total, 0);
  const md = renderMarkdown(report);
  // 크기 표(## 1)에도 gamma 행이 있으므로 사용 기록 절(## 4) 안에서만 찾는다
  const row = md.slice(md.indexOf("## 4.")).split("\n").find((l) => l.startsWith("| gamma |"));
  assert.ok(row && row.includes("기록 없음"), row);
  assert.ok(md.includes("'기록 없음'은 미사용이 아니다"));
});

test("한글 이름 Skill은 emit 형식 검사에 막힌다고 각주에 나온다", () => {
  assert.equal(byName["한글스킬"].emitNameOk, false);
  assert.equal(byName.alpha.emitNameOk, true);
  const md = renderMarkdown(report);
  assert.ok(md.includes("한글스킬"));
});

test("emit 호출을 가진 Skill을 센다 (Codex 기록 경로 각주용)", () => {
  assert.equal(byName.beta.emitsHarnessEvent, true);
  assert.equal(byName.alpha.emitsHarnessEvent, false);
});

test("기록 파일이 없으면 0건 표시 + 파일 없음 안내, 오류 없음", () => {
  const r = readUsageLogs([path.join(work, "no-such.log")]);
  assert.equal(r.filesFound, 0);
  assert.equal(r.events.length, 0);
});

test("깨진 로그 줄만 있는 파일도 죽지 않고 줄 수만 센다", () => {
  const r = readUsageLogs([brokenLogPath]);
  assert.equal(r.badLines, 3);
  assert.equal(r.events.length, 0);
});

test("기준 참고값: 과대 판정은 --oversize-bytes 기준으로 표시되고 반영된다", () => {
  const md = renderMarkdown(report);
  assert.ok(md.includes("100 바이트 (참고값. --oversize-bytes 로 바꿀 수 있음)"));
  assert.ok(md.includes("기준을 넘어도 종료 코드는 0이다"));
});

test("CLI 종료 코드 0 (큰 Skill 있음), 화면 출력에 삭제·보관 문구 없음", () => {
  const r = spawnSync(process.execPath, [cli, "--root", work, "--usage-log", logPath, "--now", NOW, "--oversize-bytes", "100"], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.stdout.includes("현재 기준 초과"));
  assert.equal(/삭제|보관|archive|delete|remove/i.test(r.stdout), false, "삭제·보관 문구가 있으면 안 된다");
});

test("CLI --json 은 파싱 가능한 JSON을 낸다", () => {
  const r = spawnSync(process.execPath, [cli, "--root", work, "--usage-log", logPath, "--now", NOW, "--json"], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  const j = JSON.parse(r.stdout);
  assert.equal(j.skills.length, 4);
  assert.equal(j.usage.perSkill.alpha.total, 2);
});

test("CLI 읽기 실패(없는 root, 로그 경로가 폴더)는 종료 코드 1", () => {
  const noRoot = spawnSync(process.execPath, [cli, "--root", path.join(work, "missing")], { encoding: "utf8" });
  assert.equal(noRoot.status, 1);
  const dirLog = spawnSync(process.execPath, [cli, "--root", work, "--usage-log", path.join(work, "usage")], { encoding: "utf8" });
  assert.equal(dirLog.status, 1);
});

test("CLI 잘못된 옵션은 종료 코드 2", () => {
  const r = spawnSync(process.execPath, [cli, "--root", work, "--oversize-bytes", "abc"], { encoding: "utf8" });
  assert.equal(r.status, 2);
});

test("CLI 기본 실행(저장소 루트)은 종료 코드 0, 사용 로그는 빈 임시 상태 경로에서 읽는다", () => {
  const home = fs.mkdtempSync(path.join(work, "xdg-"));
  const r = spawnSync(process.execPath, [cli, "--now", NOW], { encoding: "utf8", env: { ...process.env, XDG_STATE_HOME: home } });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.stdout.includes("# Skill 문서 크기·중복 점검"));
});

test("읽기 전용 증명: 실행 전후 대상 폴더 해시가 같다", () => {
  const after = hashTree(work);
  // 위 기본 실행이 만든 빈 xdg 폴더를 제외하고 비교: 실행 전 해시도 같은 시점에 다시 떠서 비교한다
  const stripped = (s) => s.split("\n").filter((l) => !l.includes("xdg-")).join("\n");
  assert.equal(stripped(after), stripped(before));
});

fs.rmSync(work, { recursive: true, force: true });
if (failed > 0) {
  process.stdout.write(`FAILED ${failed}\n`);
  process.exit(1);
}
process.stdout.write("OK test-skill-size-report\n");
