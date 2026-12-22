// Skill 문서 크기·중복·절 크기·사용 기록을 읽기 전용으로 집계한다.
// 파일을 쓰거나, 옮기거나, 지우거나, 보관 처리하지 않는다. CLI 는 scripts/skill-size-report.mjs.
// Skill 탐색은 skill-discovery.mjs, 사용 기록 형식은 harness-event.mjs(emit) 를 따른다.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { discoverSkills } from "./skill-discovery.mjs";

export const DEFAULT_OVERSIZE_BYTES = 20000; // 참고값. --oversize-bytes 로 바꾼다. 판정 기준 아님
export const PARAGRAPH_MIN_CHARS = 80; // 정규화 후 이보다 짧은 문단은 중복 비교에서 뺀다
export const DUP_TOP_N = 5;
export const SECTION_TOP_N = 3; // Skill 하나당 큰 절 개수
export const SECTION_CANDIDATE_TOP_N = 10;
export const REFERENCE_WINDOWS_DAYS = [14, 30]; // 참고 표시만. 판정·정렬에 쓰지 않는다
const DAY_MS = 86400000;
// harness-event.mjs emit 이 받는 --skill 형식 (그 밖의 이름은 기록 자체가 안 남는다)
const EMIT_SKILL_RE = /^[a-z0-9][a-z0-9:-]*$/;
const EMIT_CALL_RE = /harness-event"?\s+emit\b/;

export const bytesOf = (s) => Buffer.byteLength(s, "utf8");
export const normalizeSkillName = (name) => String(name || "").trim().replace(/^oh-my-ai:/, "");

// 파일 첫 줄이 --- 이고 닫는 --- 가 있을 때만 frontmatter 로 본다.
export function splitFrontmatter(text) {
  const lines = text.split("\n");
  if (lines[0] !== "---") return { frontmatter: "", bodyLines: lines, bodyStartLine: 1 };
  const close = lines.indexOf("---", 1);
  if (close < 0) return { frontmatter: "", bodyLines: lines, bodyStartLine: 1 };
  return {
    frontmatter: lines.slice(1, close).join("\n"),
    bodyLines: lines.slice(close + 1),
    bodyStartLine: close + 2,
  };
}

// 항상 실리는 부분: description. 접힌(>, |) 형식과 한 줄 형식을 모두 읽는다.
export function parseDescription(frontmatter) {
  const lines = frontmatter.split("\n");
  const i = lines.findIndex((l) => /^description:/.test(l));
  if (i < 0) return "";
  const first = lines[i].replace(/^description:\s*/, "");
  if (/^[>|][-+]?\s*$/.test(first)) {
    const block = [];
    for (let j = i + 1; j < lines.length && (lines[j] === "" || /^\s/.test(lines[j])); j++) {
      block.push(lines[j].trim());
    }
    return block.filter(Boolean).join(" ");
  }
  return first.replace(/^(["'])(.*)\1$/, "$2");
}

// 디렉터리 전체 바이트·파일 수. 심링크는 따라가지 않고 링크 자체 크기만 센다.
export function treeBytes(dir) {
  let bytes = 0;
  let files = 0;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isSymbolicLink()) {
      bytes += fs.lstatSync(full).size;
      files++;
    } else if (e.isDirectory()) {
      const sub = treeBytes(full);
      bytes += sub.bytes;
      files += sub.files;
    } else if (e.isFile()) {
      bytes += fs.statSync(full).size;
      files++;
    }
  }
  return { bytes, files };
}

// 딸린 파일: Skill 디렉터리에서 최상위 SKILL.md 를 뺀 나머지 전부.
export function referenceBytes(skillDir) {
  let bytes = 0;
  let files = 0;
  for (const e of fs.readdirSync(skillDir, { withFileTypes: true })) {
    if (e.isFile() && e.name === "SKILL.md") continue;
    if (e.isSymbolicLink()) {
      bytes += fs.lstatSync(path.join(skillDir, e.name)).size;
      files++;
    } else if (e.isDirectory()) {
      const sub = treeBytes(path.join(skillDir, e.name));
      bytes += sub.bytes;
      files += sub.files;
    } else if (e.isFile()) {
      bytes += fs.statSync(path.join(skillDir, e.name)).size;
      files++;
    }
  }
  return { bytes, files };
}

// "## " 단위 절. 펜스(```) 안의 줄은 절 머리로 보지 않는다. 첫 절 앞은 "(머리말)".
export function sectionsOf(bodyLines, startLine) {
  const sections = [];
  let cur = { title: "(머리말)", startLine, lines: [] };
  let fence = false;
  bodyLines.forEach((text, k) => {
    if (/^\s*```/.test(text)) fence = !fence;
    if (!fence && /^## /.test(text)) {
      sections.push(cur);
      cur = { title: text.replace(/^## /, "").trim(), startLine: startLine + k, lines: [] };
    }
    cur.lines.push(text);
  });
  sections.push(cur);
  return sections.map((s) => ({ title: s.title, startLine: s.startLine, bytes: bytesOf(s.lines.join("\n")) }));
}

// 빈 줄로 나뉜 문단. 펜스 안 줄은 제외한다(코드 블록 반복은 중복으로 보지 않는다).
export function paragraphsOf(bodyLines, startLine) {
  const out = [];
  let buf = null;
  let fence = false;
  const flush = () => {
    if (!buf) return;
    const raw = buf.lines.join("\n");
    out.push({
      startLine: buf.startLine,
      endLine: buf.startLine + buf.lines.length - 1,
      raw,
      norm: raw.replace(/\s+/g, " ").trim().toLowerCase(),
      bytes: bytesOf(raw),
    });
    buf = null;
  };
  bodyLines.forEach((text, k) => {
    const line = startLine + k;
    if (/^\s*```/.test(text)) {
      fence = !fence;
      flush();
      return;
    }
    if (fence) return;
    if (text.trim() === "") return flush();
    if (!buf) buf = { startLine: line, lines: [] };
    buf.lines.push(text);
  });
  flush();
  return out.filter((p) => p.norm.length >= PARAGRAPH_MIN_CHARS);
}

// sources: [{ label, file, paragraphs }]. 서로 다른 출처 2개 이상에 같은 정규화 문단이 있을 때만 중복이다.
// 겹친 바이트 = 첫 위치를 뺀 나머지 위치들의 바이트 합(중복으로 더 실리는 양).
export function duplicateParagraphs(sources) {
  const groups = new Map();
  for (const src of sources) {
    for (const p of src.paragraphs) {
      if (!groups.has(p.norm)) groups.set(p.norm, { raw: p.raw, occ: [] });
      groups.get(p.norm).occ.push({ label: src.label, file: src.file, startLine: p.startLine, endLine: p.endLine, bytes: p.bytes });
    }
  }
  const out = [];
  for (const g of groups.values()) {
    const labels = new Set(g.occ.map((o) => o.label));
    if (labels.size < 2) continue;
    out.push({
      preview: g.raw.replace(/\s+/g, " ").slice(0, 60),
      occurrences: g.occ,
      sources: [...labels],
      overlapBytes: g.occ.slice(1).reduce((s, o) => s + o.bytes, 0),
    });
  }
  return out.sort((a, b) => b.overlapBytes - a.overlapBytes || a.preview.localeCompare(b.preview));
}

function gitTopLevel(cwd) {
  const r = spawnSync("git", ["rev-parse", "--show-toplevel"], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  return r.status === 0 ? r.stdout.trim() : "";
}

// harness-event.mjs 의 statePaths() 와 같은 두 경로(전역 XDG + 현재 저장소 로컬 fallback).
// harness-event.mjs 는 import 시 명령을 실행하는 진입 스크립트라 모듈로 가져다 쓰지 못해 경로 규칙만 옮긴다.
export function defaultUsageLogPaths(cwd = process.cwd(), env = process.env) {
  const stateHome = env.XDG_STATE_HOME || path.join(os.homedir(), ".local", "state");
  const top = gitTopLevel(cwd) || cwd;
  return [...new Set([
    path.join(stateHome, "oh-my-ai", "harness-usage.log"),
    path.join(top, ".oh-my-ai", "state", "harness-usage.log"),
  ])];
}

// 읽기 전용. 없는 파일은 건너뛰고, 그 밖의 읽기 실패는 던진다(종료 코드 1).
// 깨진 줄은 세기만 하고 보고서를 멈추지 않는다.
export function readUsageLogs(paths) {
  const events = [];
  let badLines = 0;
  let filesFound = 0;
  for (const file of paths) {
    let text;
    try {
      text = fs.readFileSync(file, "utf8");
    } catch (e) {
      if (e.code === "ENOENT") continue;
      throw e;
    }
    filesFound++;
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      let r;
      try {
        r = JSON.parse(line);
      } catch {
        badLines++;
        continue;
      }
      if (!r || typeof r !== "object" || Array.isArray(r)) {
        badLines++;
        continue;
      }
      if (r.event !== "skill_start") continue;
      const tsMs = Date.parse(r.timestamp);
      if (!Number.isFinite(tsMs) || typeof r.skill !== "string" || !normalizeSkillName(r.skill)) {
        badLines++;
        continue;
      }
      events.push({
        skill: normalizeSkillName(r.skill),
        runtime: typeof r.runtime === "string" && r.runtime ? r.runtime : "unknown",
        tsMs,
      });
    }
  }
  return { events, badLines, filesChecked: paths.length, filesFound };
}

// Skill 별 횟수·런타임·기간. 미래 시각 기록은 세지 않는다. Skill 파일이 없는 이름은 unmatched 로 따로 센다.
export function summarizeUsage(events, skillNames, nowMs) {
  const perSkill = new Map();
  for (const name of skillNames) {
    perSkill.set(name, { total: 0, runtimes: {}, firstMs: null, lastMs: null, windows: {} });
    for (const d of REFERENCE_WINDOWS_DAYS) perSkill.get(name).windows[d] = 0;
  }
  const unmatched = new Map();
  let futureSkipped = 0;
  let firstMs = null;
  let lastMs = null;
  let total = 0;
  for (const e of events) {
    if (e.tsMs > nowMs) {
      futureSkipped++;
      continue;
    }
    total++;
    firstMs = firstMs === null || e.tsMs < firstMs ? e.tsMs : firstMs;
    lastMs = lastMs === null || e.tsMs > lastMs ? e.tsMs : lastMs;
    const s = perSkill.get(e.skill);
    if (!s) {
      unmatched.set(e.skill, (unmatched.get(e.skill) || 0) + 1);
      continue;
    }
    s.total++;
    s.runtimes[e.runtime] = (s.runtimes[e.runtime] || 0) + 1;
    s.firstMs = s.firstMs === null || e.tsMs < s.firstMs ? e.tsMs : s.firstMs;
    s.lastMs = s.lastMs === null || e.tsMs > s.lastMs ? e.tsMs : s.lastMs;
    for (const d of REFERENCE_WINDOWS_DAYS) {
      if (nowMs - e.tsMs <= d * DAY_MS) s.windows[d]++;
    }
  }
  return {
    perSkill,
    unmatched: [...unmatched.entries()].map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count || a.name.localeCompare(b.name)),
    futureSkipped,
    total,
    firstMs,
    lastMs,
  };
}

// 한 Skill 의 크기·절·도구 호출 여부를 잰다. 읽기 실패는 던진다.
export function measureSkill(entry) {
  const text = fs.readFileSync(entry.skillFile, "utf8");
  const { frontmatter, bodyLines, bodyStartLine } = splitFrontmatter(text);
  const desc = parseDescription(frontmatter);
  const ref = referenceBytes(entry.dir);
  const body = bodyLines.join("\n");
  const sections = sectionsOf(bodyLines, bodyStartLine).filter((s) => s.title !== "(머리말)");
  const emitLines = bodyLines.filter((l) => EMIT_CALL_RE.test(l)).length;
  return {
    name: entry.name,
    relPath: entry.relPath,
    tier: entry.tier || null,
    skillBytes: bytesOf(text),
    skillLines: text.endsWith("\n") ? text.split("\n").length - 1 : text.split("\n").length,
    frontmatterBytes: bytesOf(frontmatter),
    descriptionBytes: bytesOf(desc),
    bodyBytes: bytesOf(body),
    refBytes: ref.bytes,
    refFiles: ref.files,
    emitLines,
    emitsHarnessEvent: emitLines > 0,
    emitNameOk: EMIT_SKILL_RE.test(entry.name),
    sections: sections.sort((a, b) => b.bytes - a.bytes).slice(0, SECTION_TOP_N),
    paragraphs: paragraphsOf(bodyLines, bodyStartLine),
  };
}

// 전체 수집. repoRoot 아래 skills/ 와 instructions/harness.md 를 읽는다. 쓰지 않는다.
export function collectReport({ repoRoot, usagePaths, nowMs, oversizeBytes = DEFAULT_OVERSIZE_BYTES }) {
  const discovery = discoverSkills(repoRoot);
  if (discovery.errors.length > 0) throw new Error(discovery.errors.join("; "));
  const warnings = [...discovery.warnings];

  const skills = discovery.skills
    .map(measureSkill)
    .sort((a, b) => b.skillBytes - a.skillBytes || a.name.localeCompare(b.name));

  const sources = skills.map((s) => ({ label: s.name, file: s.relPath, paragraphs: s.paragraphs }));
  let harnessFound = false;
  try {
    const text = fs.readFileSync(path.join(repoRoot, "instructions", "harness.md"), "utf8");
    const { bodyLines, bodyStartLine } = splitFrontmatter(text);
    sources.push({ label: "instructions/harness.md", file: "instructions/harness.md", paragraphs: paragraphsOf(bodyLines, bodyStartLine) });
    harnessFound = true;
  } catch (e) {
    if (e.code !== "ENOENT") throw e;
    warnings.push("instructions/harness.md 없음: 원칙 문서와의 중복 비교는 건너뜀");
  }
  const dups = duplicateParagraphs(sources);
  for (const s of skills) delete s.paragraphs;

  const sectionCandidates = skills
    .flatMap((s) => s.sections.map((sec) => ({ skill: s.name, title: sec.title, bytes: sec.bytes, startLine: sec.startLine, file: s.relPath })))
    .sort((a, b) => b.bytes - a.bytes || a.skill.localeCompare(b.skill))
    .slice(0, SECTION_CANDIDATE_TOP_N);

  const logs = readUsageLogs(usagePaths);
  const summary = summarizeUsage(logs.events, new Set(skills.map((s) => s.name)), nowMs);

  return {
    nowIso: new Date(nowMs).toISOString(),
    oversizeBytes,
    harnessFound,
    warnings,
    skills,
    duplicates: { groupCount: dups.length, top: dups.slice(0, DUP_TOP_N) },
    sectionCandidates,
    usage: {
      filesChecked: logs.filesChecked,
      filesFound: logs.filesFound,
      badLines: logs.badLines,
      total: summary.total,
      futureSkipped: summary.futureSkipped,
      firstIso: summary.firstMs === null ? null : new Date(summary.firstMs).toISOString(),
      lastIso: summary.lastMs === null ? null : new Date(summary.lastMs).toISOString(),
      perSkill: Object.fromEntries([...summary.perSkill.entries()].map(([name, s]) => [name, {
        total: s.total,
        runtimes: s.runtimes,
        lastIso: s.lastMs === null ? null : new Date(s.lastMs).toISOString(),
        windows: s.windows,
      }])),
      unmatched: summary.unmatched,
    },
  };
}

const cell = (s) => String(s).replace(/\|/g, "\\|").replace(/\n/g, " ");

function usageCell(u) {
  if (!u || u.total === 0) return "기록 없음";
  return String(u.total);
}

function runtimeText(rt) {
  const keys = Object.keys(rt || {});
  return keys.length === 0 ? "-" : keys.map((k) => `${k} ${rt[k]}`).join(" · ");
}

// 화면용 Markdown. 삭제·보관·정리 판정 문구를 넣지 않는다(테스트가 확인).
export function renderMarkdown(r) {
  const L = [];
  const totalBytes = r.skills.reduce((s, x) => s + x.skillBytes, 0);
  const overCount = r.skills.filter((s) => s.skillBytes > r.oversizeBytes).length;
  L.push("# Skill 문서 크기·중복 점검 (읽기 전용)", "");
  L.push(`- 기준 시각: ${r.nowIso}`);
  L.push(`- 점검 대상: Skill ${r.skills.length}개, SKILL.md 합계 ${totalBytes} 바이트`);
  L.push(`- 큰 Skill 기준: ${r.oversizeBytes} 바이트 (참고값. --oversize-bytes 로 바꿀 수 있음). 현재 기준 초과 ${overCount}개`);
  L.push("- 이 보고서는 파일을 쓰거나 옮기거나 지우지 않는다. 기준을 넘어도 종료 코드는 0이다.");
  for (const w of r.warnings) L.push(`- 주의: ${w}`);
  L.push("");

  L.push("## 1. Skill별 크기", "");
  L.push("| Skill | SKILL.md (바이트) | 줄 | description (항상 실림, 바이트) | 본문 (호출 때 실림, 바이트) | 딸린 파일 (바이트 / 개수) | 기준 |");
  L.push("| --- | --- | --- | --- | --- | --- | --- |");
  for (const s of r.skills) {
    L.push(`| ${cell(s.name)} | ${s.skillBytes} | ${s.skillLines} | ${s.descriptionBytes} | ${s.bodyBytes} | ${s.refBytes} / ${s.refFiles} | ${s.skillBytes > r.oversizeBytes ? "초과" : "-"} |`);
  }
  L.push("");

  L.push("## 2. 중복 지침 (상위 5개)", "");
  L.push(`- 기준: 정규화 후 ${PARAGRAPH_MIN_CHARS}자 이상인 문단이 서로 다른 파일 2개 이상에 같은 내용으로 있는 곳. 코드 블록 안은 제외.`);
  L.push(`- 중복 묶음 전체 ${r.duplicates.groupCount}개 중 상위 ${r.duplicates.top.length}개. 겹친 바이트 = 첫 위치를 뺀 나머지 위치들의 바이트 합.`, "");
  if (r.duplicates.top.length === 0) {
    L.push("중복 문단 없음.", "");
  } else {
    L.push("| 순위 | 겹친 바이트 | 위치 (파일:줄, 바이트) | 문단 앞부분 |", "| --- | --- | --- | --- |");
    r.duplicates.top.forEach((d, i) => {
      const locs = d.occurrences.map((o) => `${o.file}:${o.startLine}-${o.endLine} (${o.bytes})`).join("<br>");
      L.push(`| ${i + 1} | ${d.overlapBytes} | ${locs} | ${cell(d.preview)} |`);
    });
    L.push("");
  }

  L.push("## 3. 참조 문서 분리 검토 후보 (절 기준 상위 10개)", "");
  L.push("- 검토 후보일 뿐이다. 분리를 권하는 판정이 아니다. 절은 ## 단위, 펜스 안 줄 제외.", "");
  if (r.sectionCandidates.length === 0) {
    L.push("후보 없음.", "");
  } else {
    L.push("| Skill | 절 | 바이트 | 시작 줄 |", "| --- | --- | --- | --- |");
    for (const c of r.sectionCandidates) L.push(`| ${cell(c.skill)} | ${cell(c.title)} | ${c.bytes} | ${c.file}:${c.startLine} |`);
    L.push("");
  }

  L.push("## 4. 사용 기록", "");
  const u = r.usage;
  L.push(`- 기록 파일: 확인 ${u.filesChecked}개 중 존재 ${u.filesFound}개`);
  if (u.filesFound === 0) L.push("- 기록 파일이 없어 모든 Skill이 '기록 없음'이다. 이것은 사용하지 않았다는 뜻이 아니다.");
  L.push(`- 기록 기간: ${u.firstIso ?? "-"} ~ ${u.lastIso ?? "-"} (UTC)`);
  L.push(`- skill_start 기록 ${u.total}건, 깨진 줄 ${u.badLines}건, 미래 시각 제외 ${u.futureSkipped}건`);
  L.push(`- 참고 표시: 최근 ${REFERENCE_WINDOWS_DAYS.join("일·")}일 횟수는 참고용이며 판정·정렬·종료 코드에 쓰지 않는다.`, "");
  const rows = r.skills.map((s) => ({ name: s.name, p: u.perSkill[s.name] }))
    .sort((a, b) => (b.p.total - a.p.total) || a.name.localeCompare(b.name));
  L.push("| Skill | 런타임별 횟수 | 전체 | 최근 14일 | 최근 30일 | 마지막 기록 (UTC) |", "| --- | --- | --- | --- | --- | --- |");
  for (const x of rows) {
    L.push(`| ${cell(x.name)} | ${runtimeText(x.p.runtimes)} | ${usageCell(x.p)} | ${x.p.total ? x.p.windows[14] : "-"} | ${x.p.total ? x.p.windows[30] : "-"} | ${x.p.lastIso ?? "-"} |`);
  }
  L.push("");
  if (u.unmatched.length > 0) {
    L.push("Skill 파일이 없는 기록 이름 (접두어 oh-my-ai: 는 합쳐서 셈):");
    for (const x of u.unmatched) L.push(`- ${cell(x.name)}: ${x.count}건`);
    L.push("");
  }

  const emitNames = r.skills.filter((s) => s.emitsHarnessEvent).map((s) => s.name);
  const badNames = r.skills.filter((s) => !s.emitNameOk).map((s) => s.name);
  L.push("각주 (기록 없음의 원인, 코드로 확인. 실제 세션 대조는 하지 않음):");
  L.push("- '기록 없음'은 미사용이 아니다. 기록이 남지 않는 경로가 있다.");
  L.push("- (a) Claude: 기록은 claude/settings.json 의 Skill 도구 PostToolUse 훅으로만 남는다. 사용자가 슬래시 명령으로 직접 부르면 Skill 도구 호출을 거치지 않아 기록이 빠지는 것으로 보인다.");
  L.push(`- (b) Codex: codex/hooks.json 에 Skill 기록 훅이 없다. 본문에 harness-event emit 명령이 있는 ${emitNames.length}개(${emitNames.join(", ") || "없음"})만 모델이 스스로 실행할 때 남는다.`);
  L.push(`- (b') 한글 이름 Skill(${badNames.join(", ") || "없음"})은 harness-event 의 --skill 형식 검사(영문 소문자·숫자·하이픈)에 막혀 기록이 남지 않는다.`);
  L.push("- (c) 로그 위치: 전역 로그 쓰기가 실패하면 현재 저장소의 .oh-my-ai/state 로 fallback한다. 이 보고서는 실행한 저장소의 두 로그만 읽으므로, 다른 저장소에 남은 fallback 기록은 빠진다.");
  return L.join("\n") + "\n";
}
