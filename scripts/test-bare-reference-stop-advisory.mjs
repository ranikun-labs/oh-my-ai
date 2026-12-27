#!/usr/bin/env node
// RPL-351: 설명 없이 번호만 쓴 참조를 찾는 판정(scripts/lib/bare-reference-stop-advisory.mjs)을 검증한다.
// 판정 함수를 직접 호출한다. advisory 이므로 어떤 입력에서도 decision/reason 키가 없어야 한다.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { bareReferenceNextTurnNotice, evaluateBareReferenceAdvisory, findBareReferences } from "./lib/bare-reference-stop-advisory.mjs";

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

// --- 다음 사용자 입력 때 AI에게 알리는 경로(UserPromptSubmit) ---
// 실제 진입점(oh-my-ai.mjs hook claude UserPromptSubmit)을 자식 프로세스로 실행한다. HOME·XDG_STATE_HOME·cwd는 임시 폴더다.
const cliPath = path.join(path.dirname(fileURLToPath(import.meta.url)), "oh-my-ai.mjs");
const userLine = (text) => JSON.stringify({ type: "user", message: { role: "user", content: text } });
const assistantLine = (text) => JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text }] } });
const inTempDir = (fn) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bare-ref-next-turn-"));
  try {
    fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
};
const writeTranscript = (dir, ...lines) => {
  const file = path.join(dir, "t.jsonl");
  fs.writeFileSync(file, `${lines.join("\n")}\n`);
  return file;
};
// 반환: 응답 JSON(출력이 없으면 null). JSON이 둘 이상이면 JSON.parse가 실패한다.
const submit = (dir, event, env = {}, eventName = "UserPromptSubmit") => {
  const result = spawnSync(process.execPath, [cliPath, "hook", "claude", eventName], {
    input: JSON.stringify({ hook_event_name: eventName, prompt: "고마워", cwd: dir, ...event }),
    encoding: "utf8",
    cwd: dir,
    env: { PATH: process.env.PATH, HOME: dir, XDG_STATE_HOME: path.join(dir, "state"), ...env },
  });
  assert.equal(result.status, 0, result.stderr);
  if (!result.stdout.trim()) return null;
  const parsed = JSON.parse(result.stdout);
  assert.equal("decision" in parsed, false, result.stdout);
  return parsed;
};
const contextOf = (out) => out?.hookSpecificOutput?.additionalContext ?? "";

// 직전 답변에 번호만 있으면 AI에게 알린다. 답변 본문은 옮기지 않고 번호만, 최대 3줄이다.
check(() => inTempDir((dir) => {
  const file = writeTranscript(dir, userLine("상태 알려줘"), assistantLine("🟡 RPL-348 병합 zq\n- #556"), userLine("고마워"));
  const out = submit(dir, { transcript_path: file });
  assert.equal(out?.hookSpecificOutput?.hookEventName, "UserPromptSubmit");
  const context = contextOf(out);
  assert.ok(context.includes(PREFIX), context);
  assert.ok(context.includes("RPL-348") && context.includes("#556"), context);
  assert.ok(!context.includes("🟡") && !context.includes("zq"), context);
  assert.ok(context.split("\n").length <= 3, context);
}));

// 설명이 있거나 표·코드·인용이면 아무것도 출력하지 않는다.
check(() => inTempDir((dir) => {
  for (const text of [
    "RPL-348 불만 신호 안내 문구를 추가했습니다",
    "| RPL-1 | 병합 |",
    "```\nRPL-1\n```",
    "`RPL-1`",
    "> RPL-1 병합",
  ]) {
    assert.equal(submit(dir, { transcript_path: writeTranscript(dir, userLine("상태"), assistantLine(text)) }), null, text);
  }
}));

// 사용자 프롬프트에만 번호가 있으면 알리지 않는다(훅 입력과 transcript 양쪽).
check(() => inTempDir((dir) => {
  const file = writeTranscript(dir, assistantLine("요청하신 변경을 모두 확인했습니다"), userLine("RPL-348"));
  assert.ok(!contextOf(submit(dir, { transcript_path: file, prompt: "RPL-348" })).includes(PREFIX));
}));

// 라우팅·결정 알림과 함께여도 응답 JSON은 하나이고 세 알림이 모두 남는다.
check(() => inTempDir((dir) => {
  // 상태 폴더(dir/state)가 저장소 안에 있으면 저장을 거부하므로 저장소는 하위 폴더에 만든다.
  const repo = path.join(dir, "repo");
  assert.equal(spawnSync("git", ["init", "-q", repo]).status, 0);
  submit(dir, {
    cwd: repo,
    session_id: "s-bare-ref",
    tool_name: "AskUserQuestion",
    tool_input: { questions: [{ question: "범위를 어떻게 할까요?", header: "범위", options: [{ label: "A안" }, { label: "B안" }] }] },
    tool_response: { answers: { "범위를 어떻게 할까요?": "A안" } },
  }, {}, "PostToolUse");
  const prompt = "반복 작업 자동화 스킬 만들어줘";
  const file = writeTranscript(dir, userLine("상태"), assistantLine("- #556"));
  const context = contextOf(submit(dir, { cwd: repo, prompt, session_id: "s-bare", transcript_path: file }));
  assert.ok(context.includes("[HARNESS:prompt-routing]"), context);
  assert.match(context, /기록 안 된 Owner 결정 1개/);
  assert.ok(context.includes(PREFIX) && context.includes("#556"), context);
}));

// transcript 없음·손상·폴더·끄기 설정은 조용히 통과한다. 매우 큰 파일은 끝부분만 읽어 제한 시간(5초) 안에 끝난다.
check(() => inTempDir((dir) => {
  assert.equal(submit(dir, {}), null);
  assert.equal(submit(dir, { transcript_path: path.join(dir, "missing.jsonl") }), null);
  assert.equal(submit(dir, { transcript_path: dir }), null);
  assert.equal(submit(dir, { transcript_path: 123 }), null);
  assert.equal(submit(dir, { transcript_path: writeTranscript(dir, "{broken", "\u0000\u0001") }), null);
  const bare = writeTranscript(dir, userLine("상태"), assistantLine("- #556"));
  assert.equal(submit(dir, { transcript_path: bare }, { HARNESS_BARE_REF_ADVISORY: "off" }), null);
  const filler = userLine("x".repeat(1024 * 1024));
  const big = writeTranscript(dir, ...Array(30).fill(filler), assistantLine("- #556"));
  const started = Date.now();
  assert.ok(contextOf(submit(dir, { transcript_path: big })).includes("#556"));
  assert.ok(Date.now() - started < 5000, "large transcript must stay within the hook timeout");
}));

// 문구 함수: 번호만 뽑고(링크는 번호로 줄임) 중복을 없애며 3개까지만 적는다. 주소 뒤에 붙은 글은 옮기지 않는다.
check(() => inTempDir((dir) => {
  const notice = (text) => bareReferenceNextTurnNotice({ transcript_path: writeTranscript(dir, assistantLine(text)) }, {});
  const linked = notice("- [#7](https://github.com/x/y/pull/7)\n- https://github.com/x/y/pull/8?token=abc\n- https://j.example/browse/ABC-9?q=zq");
  assert.ok(linked.includes("#7") && linked.includes("x/y#8") && linked.includes("ABC-9"), linked);
  assert.ok(!linked.includes("http") && !linked.includes("abc") && !linked.includes("zq"), linked);
  const many = notice("- #1\n- #1\n- #2\n- #3\n- #4");
  assert.ok(many.includes("#1, #2, #3 외 1개"), many);
  assert.ok(!many.includes("#4"), many);
  assert.equal(bareReferenceNextTurnNotice("{not json", {}), "");
  assert.equal(bareReferenceNextTurnNotice(null, {}), "");
}));

// 비정상으로 긴 이름은 잘라서 싣고, GitHub 최대 길이(소유자 39자, 저장소 100자)의 정상 참조는 그대로 싣는다.
check(() => inTempDir((dir) => {
  const notice = (text) => bareReferenceNextTurnNotice({ transcript_path: writeTranscript(dir, assistantLine(text)) }, {});
  const longest = `${"o".repeat(39)}/${"r".repeat(100)}#123456`;
  assert.ok(notice(`- ${longest}`).includes(`: ${longest}. `), "valid reference must stay intact");
  const long = notice(`- x/${"a".repeat(900)}#1`);
  assert.ok(long.startsWith(PREFIX) && long.includes("x/aaa"), long);
  assert.ok(!long.includes("a".repeat(150)), `long name must be clipped: ${long.length} chars`);
}));

console.log(`bare reference advisory PASS: ${cases} cases`);
