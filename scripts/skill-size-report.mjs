#!/usr/bin/env node
// Skill 문서 크기·중복·절 크기·사용 기록을 읽기 전용으로 보고한다. 파일을 쓰지 않는다.
//
//   node scripts/skill-size-report.mjs                  Markdown 을 화면에 출력
//   node scripts/skill-size-report.mjs --json           JSON 을 화면에 출력
//   node scripts/skill-size-report.mjs --oversize-bytes 15000
//   node scripts/skill-size-report.mjs --root <dir>     다른 저장소 트리 점검(테스트용)
//   node scripts/skill-size-report.mjs --usage-log <file>   사용 로그 지정(여러 번 가능, 기본은 harness-event 와 같은 두 경로)
//   node scripts/skill-size-report.mjs --now <ISO>      기준 시각 고정(테스트용)
//
// 종료 코드: 0 = 정상(큰 Skill이 있어도 0). 1 = 읽기 실패(Skill 구조 오류 포함). 2 = 잘못된 옵션.
// 기준 20,000 바이트는 참고값이다. 판정·삭제·보관 기능은 없다.
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_OVERSIZE_BYTES,
  collectReport,
  defaultUsageLogPaths,
  renderMarkdown,
} from "./lib/skill-size-report.mjs";

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = path.resolve(MODULE_DIR, "..");

function usageError(message) {
  console.error(`오류: ${message}`);
  console.error("사용법: node scripts/skill-size-report.mjs [--json] [--oversize-bytes N] [--root DIR] [--usage-log FILE]... [--now ISO]");
  process.exit(2);
}

let values;
try {
  ({ values } = parseArgs({
    options: {
      json: { type: "boolean", default: false },
      "oversize-bytes": { type: "string" },
      root: { type: "string" },
      "usage-log": { type: "string", multiple: true },
      now: { type: "string" },
    },
    strict: true,
  }));
} catch (e) {
  usageError(e.message);
}

let oversizeBytes = DEFAULT_OVERSIZE_BYTES;
if (values["oversize-bytes"] !== undefined) {
  if (!/^\d+$/.test(values["oversize-bytes"]) || Number(values["oversize-bytes"]) <= 0) usageError("--oversize-bytes 는 양의 정수여야 한다");
  oversizeBytes = Number(values["oversize-bytes"]);
}
let nowMs = Date.now();
if (values.now !== undefined) {
  nowMs = Date.parse(values.now);
  if (!Number.isFinite(nowMs)) usageError("--now 는 ISO 시각이어야 한다");
}
const repoRoot = values.root ? path.resolve(values.root) : DEFAULT_ROOT;

try {
  const usagePaths = values["usage-log"]?.length
    ? values["usage-log"].map((p) => path.resolve(p))
    : defaultUsageLogPaths(process.cwd(), process.env);
  const report = collectReport({ repoRoot, usagePaths, nowMs, oversizeBytes });
  if (values.json) {
    process.stdout.write(JSON.stringify(report, null, 2) + "\n");
  } else {
    process.stdout.write(renderMarkdown(report));
  }
} catch (e) {
  console.error(`읽기 실패: ${e.message}`);
  process.exit(1);
}
