#!/usr/bin/env node
// RPL-351: 설명 없이 번호만 쓴 참조를 찾는 판정(scripts/lib/bare-reference-stop-advisory.mjs)을 검증한다.
// 판정 함수를 직접 호출한다. advisory 이므로 어떤 입력에서도 decision/reason 키가 없어야 한다.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { evaluateBareReferenceAdvisory, findBareReferences } from "./lib/bare-reference-stop-advisory.mjs";

const PREFIX = "[HARNESS:bare-ref]";
let cases = 0;
const check = (fn) => {
  fn();
  cases += 1;
};
const warned = (text, env = {}) => {
  const out = evaluateBareReferenceAdvisory({ last_assistant_message: text }, env);
  assert.ok(out && typeof out.systemMessage === "string" && out.systemMessage.startsWith(PREFIX), `expected warning for: ${text}`);
  assert.equal("decision" in out, false, "advisory must not return decision");
  assert.equal("reason" in out, false, "advisory must not return reason");
  return out;
};
const silent = (text, env = {}) => {
  assert.equal(evaluateBareReferenceAdvisory({ last_assistant_message: text }, env), null, `unexpected warning for: ${text}`);
};

// 경고 대상
check(() => warned("🟡 RPL-348 병합"));
check(() => warned("- #556"));
check(() => warned("https://github.com/x/y/pull/1"));
check(() => assert.equal(findBareReferences("🟡 RPL-348 병합").length, 1));
check(() => assert.equal(findBareReferences("- #556").length, 1));

// 경고 없음
check(() => silent("[ranikun-labs/oh-my-ai#556](https://github.com/ranikun-labs/oh-my-ai/pull/556) — 불만 신호 안내 추가"));
check(() => silent("```\nRPL-1\n```"));
check(() => silent("`RPL-1`"));
check(() => silent("| RPL-1 | 불만 신호 안내 추가 |"));
check(() => silent("> RPL-1 병합 요청"));
check(() => silent("feat(x): RPL-1 불만 신호 안내 추가"));
check(() => silent("feat(report): RPL-351 설명 없이 번호만 쓴 보고를 찾아 경고하는 판정 추가"));

// 환경변수·잘못된 입력은 전부 null(fail-open)
check(() => assert.equal(evaluateBareReferenceAdvisory({ last_assistant_message: "🟡 RPL-348 병합" }, { HARNESS_BARE_REF_ADVISORY: "off" }), null));
check(() => assert.equal(evaluateBareReferenceAdvisory("{not json"), null));
check(() => assert.equal(evaluateBareReferenceAdvisory({}), null));
check(() => assert.equal(evaluateBareReferenceAdvisory(null), null));
check(() => assert.equal(evaluateBareReferenceAdvisory(["RPL-1"]), null));
check(() => assert.equal(evaluateBareReferenceAdvisory({ last_assistant_message: 123 }), null));
check(() => assert.deepEqual(findBareReferences(undefined), []));

// 요약은 최대 3줄만 싣는다
check(() => {
  const out = warned("- #1\n- #2\n- #3\n- #4");
  assert.ok(out.systemMessage.includes("#3"), out.systemMessage);
  assert.ok(!out.systemMessage.includes("#4"), out.systemMessage);
});

// transcript 경로로 마지막 assistant 텍스트를 읽는다
check(() => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bare-ref-advisory-"));
  try {
    const file = path.join(dir, "t.jsonl");
    const line = (o) => JSON.stringify(o);
    fs.writeFileSync(file, [
      line({ type: "user", message: { role: "user", content: "상태 알려줘" } }),
      line({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "🟡 RPL-348 병합" }] } }),
    ].join("\n") + "\n");
    warned_from_transcript(file);
    assert.equal(evaluateBareReferenceAdvisory({ transcript_path: path.join(dir, "missing.jsonl") }), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
function warned_from_transcript(file) {
  const out = evaluateBareReferenceAdvisory({ transcript_path: file });
  assert.ok(out && out.systemMessage.startsWith(PREFIX), "expected warning from transcript");
  assert.equal("decision" in out, false);
}

// 2000자 초과 줄은 검사하지 않고 건너뛴다(정규식 지연 방지). 1초 안에 끝나야 한다.
check(() => {
  const huge = `${"[".repeat(100000)}](x) RPL-1`;
  const started = Date.now();
  assert.equal(evaluateBareReferenceAdvisory({ last_assistant_message: huge }), null);
  assert.equal(findBareReferences(huge).length, 0);
  assert.ok(Date.now() - started < 1000, "long line must be skipped quickly");
});

// 실제 Stop 훅 진입점(oh-my-ai.mjs hook claude Stop)을 자식 프로세스로 실행한다.
// 다른 Stop advisory 를 끄고 HOME/XDG_STATE_HOME 을 임시 디렉터리로 둔다. 차단(decision)은 없어야 한다.
check(() => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bare-ref-hook-"));
  try {
    const cli = path.join(path.dirname(fileURLToPath(import.meta.url)), "oh-my-ai.mjs");
    const result = spawnSync(process.execPath, [cli, "hook", "claude", "Stop"], {
      input: JSON.stringify({ last_assistant_message: "🟡 RPL-348 병합", stop_hook_active: true }),
      encoding: "utf8",
      env: {
        PATH: process.env.PATH,
        HOME: dir,
        XDG_STATE_HOME: path.join(dir, "state"),
        HARNESS_REPORT_LANG: "any",
        HARNESS_OWNER_HANDOFF_ADVISORY: "off",
      },
    });
    assert.equal(result.status, 0, result.stderr);
    const parsed = JSON.parse(result.stdout.trim());
    assert.ok(parsed.systemMessage?.includes(PREFIX), result.stdout);
    assert.equal("decision" in parsed, false, result.stdout);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

console.log(`bare reference advisory PASS: ${cases} cases`);
