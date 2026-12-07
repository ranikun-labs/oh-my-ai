#!/usr/bin/env node
// 소통 규격(docs/harness/communication-spec.md) "내부 상태값·영어 약어를 본문에 그대로 쓰지 않는다" 안내 검사.
// 경고만 하고 막지 않는다: 항상 종료 코드 0. 인자 오류만 2.
// 건너뛰는 곳: 코드 블록(```), 괄호 안 원어 — 예: "실행 안 함(NOT_RUN)" 은 경고하지 않는다.
// 사람이 읽기 쉬운지는 판정하지 않는다. 목록에 없는 용어도 잡지 않는다.
import fs from "node:fs";

export const TERMS = [
  ["NOT_RUN", "실행 안 함"],
  ["MERGE_READY", "합칠 준비 됨"],
  ["UNKNOWN", "확인 못 함"],
  ["BLOCKED", "막힘"],
  ["PENDING", "대기 중"],
  ["PASS", "통과"],
  ["FAIL", "실패"],
  ["advisory", "안내만 하는 검사"],
];

// 괄호 안 내용을 지운다. 반괄호·전각괄호 모두. 중첩은 한 단계만 본다.
const stripParenthesized = line => line.replace(/\([^()]*\)|（[^（）]*）/gu, " ");

// CommonMark 펜스 규칙: 여는 줄은 들여쓰기 0~3칸 뒤에 백틱 3개 이상 또는 틸드 3개 이상.
// 닫는 줄은 같은 문자이고 길이가 여는 줄 이상이며, 뒤에 공백만 올 수 있다.
// 예: ````(4개) 블록 안의 ```(3개) 줄은 닫는 줄이 아니다.
// 백틱 여는 줄의 info string에는 백틱이 올 수 없다: "```PASS``` 결과"는 펜스가 아니다(검수 MAJOR).
// 틸드 여는 줄은 info string 제약을 그대로 둔다.
const OPEN_FENCE = /^ {0,3}(`{3,}(?=[^`]*$)|~{3,})/;
const CLOSE_FENCE = /^ {0,3}(`{3,}|~{3,})\s*$/;

export function findTermWarnings(text) {
  const warnings = [];
  let fence = null; // { char, length } while inside a fenced block
  text.split(/\r?\n/).forEach((raw, index) => {
    if (fence) {
      const close = raw.match(CLOSE_FENCE);
      if (close && close[1][0] === fence.char && close[1].length >= fence.length) fence = null;
      return;
    }
    const open = raw.match(OPEN_FENCE);
    if (open) { fence = { char: open[1][0], length: open[1].length }; return; }
    const line = stripParenthesized(raw);
    for (const [term, plain] of TERMS) {
      // 앞이 영문자·밑줄이 아니면 잡는다: PASSED·FAILURE 같은 합성어도 원어 노출이다.
      // 파일 경로·명령(f1-report-advisory.mjs 등)은 앞뒤가 - / . 이므로 제외한다.
      const pattern = new RegExp(`(?<![A-Za-z_\\-/.])${term}(?![\\-/.][A-Za-z])`, term === "advisory" ? "i" : "");
      if (pattern.test(line)) {
        warnings.push({ line: index + 1, term, plain, text: raw.trim() });
      }
    }
  });
  return warnings;
}

const isMain = import.meta.url === new URL(`file://${process.argv[1]}`).href;
if (isMain) {
  const file = process.argv[2];
  if (!file || process.argv.length > 3) {
    console.error("usage: node scripts/communication-term-advisory.mjs <report.md>");
    process.exit(2);
  }
  let text;
  try { text = fs.readFileSync(file, "utf8"); } catch (error) {
    console.error(`cannot read ${file}: ${error.message}`);
    process.exit(2);
  }
  const warnings = findTermWarnings(text);
  for (const w of warnings) {
    console.log(`경고 ${file}:${w.line}: "${w.term}" → "${w.plain} (${w.term})"처럼 쉬운 말로 쓰고 원어는 괄호에 두세요 | ${w.text}`);
  }
  console.log(warnings.length ? `안내: 금지 용어 ${warnings.length}건 (막지 않음)` : "안내: 금지 용어 없음");
  process.exit(0);
}
