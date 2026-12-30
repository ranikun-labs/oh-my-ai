#!/usr/bin/env node
// RPL-541 deep output cap: AI_REVIEW_MAX_TOKENS 설정·스트리밍(SSE) 해석·토큰 구분 기록 시험.
// 가짜 fetch·가짜 git 만 쓴다. 네트워크·실제 토큰·모델 호출 없음.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { API_URL, OAUTH_URL, renderComment, runAutoReviewCi } from "./auto-review-ci.mjs";
import { buildReviewRequest } from "./lib/auto-review-request.mjs";
import { STREAM_KIND, readSseMessage } from "./lib/auto-review-stream.mjs";

const HEAD = "a".repeat(40);
const BASE = "b".repeat(40);
const REPO = "ranikun-labs/oh-my-ai";
const PATH = "src/a.mjs";
const TOKEN_REQ_URL = "https://oidc.example.test/token?api-version=2.0";
const REQ_TOKEN = "REQ-TOKEN-SECRET-FAKE-0101";
const JWT = "eyJ.FAKE-JWT-SECRET-0102.sig";
const ACCESS = "sk-ant-oat01-FAKE-ACCESS-SECRET-0103";
const SENTINEL = "SENTINEL-THINK-0777";
const SENTINEL_TEXT = "SENTINEL-TEXT-0888";
const WIF_ENV = {
  ACTIONS_ID_TOKEN_REQUEST_URL: TOKEN_REQ_URL,
  ACTIONS_ID_TOKEN_REQUEST_TOKEN: REQ_TOKEN,
  ANTHROPIC_FEDERATION_RULE_ID: "fdrl_FAKE",
  ANTHROPIC_ORGANIZATION_ID: "org-FAKE",
  AI_REVIEW_MODEL: "claude-test-model",
};
const COV_IDS = ["logic", "contract", "authz", "idempotency", "concurrency", "data", "regression", "deploy_rollback", "tests"];
const verdictJson = () =>
  JSON.stringify({
    verdict: "MERGE_READY",
    blocker: 0,
    major: 0,
    minor: 0,
    reviewed_files: [PATH],
    findings: [],
    missing_context: [],
    coverage: COV_IDS.map((item) => ({ item, status: "CHECKED", note: "확인함 — 근거 한글 🙂" })),
  });

let passed = 0;
async function check(name, fn) {
  await fn();
  passed += 1;
  console.log(`PASS ${name}`);
}

// 가짜 git: 변경 파일 1개. 합류점·범위 git 호출은 실패시켜 전체 검수로 간다.
const fakeGit = (args) => {
  if (args[0] !== "diff") throw new Error("git 미지원(시험)");
  return args.includes("--name-only") ? `${PATH}\0` : "+change\n";
};

// 호출 기록: 토큰 교환·OIDC·Messages 호출을 따로 센다.
function makeFetch(apiRes) {
  const calls = [];
  const apiCalls = [];
  const fetchImpl = async (url, init) => {
    calls.push(String(url));
    if (String(url).startsWith(TOKEN_REQ_URL.split("?")[0])) return { ok: true, status: 200, json: async () => ({ value: JWT }) };
    if (url === OAUTH_URL) return { ok: true, status: 200, json: async () => ({ access_token: ACCESS }) };
    if (url === API_URL) {
      apiCalls.push(JSON.parse(init.body));
      return apiRes(init);
    }
    throw new Error("예상하지 못한 URL(시험)");
  };
  return { fetchImpl, calls, apiCalls };
}

const jsonRes = (body) => ({ ok: true, status: 200, json: async () => body });
const streamRes = (stream) => ({ ok: true, status: 200, body: stream, json: async () => { throw new Error("스트림 응답을 json 으로 읽음(시험)"); } });
function streamOf(bytes) {
  return new ReadableStream({
    start(c) {
      for (const b of bytes) c.enqueue(b);
      c.close();
    },
  });
}
// 한 바이트씩 나눈 조각(UTF-8 글자 경계도 깨진다).
const oneByteChunks = (text) => [...Buffer.from(text, "utf8")].map((b) => Uint8Array.of(b));
const ev = (type, data = {}) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
function sseText({ thinking = true, usage = { output_tokens: 500, output_tokens_details: { thinking_tokens: 300 } }, stopReason = "end_turn", stop = true, errorAt = null } = {}) {
  const v = verdictJson();
  const half = Math.floor(v.length / 2);
  const parts = [
    ev("message_start", { message: { id: "m1", type: "message", role: "assistant", model: "claude-observed-model", content: [], usage: { input_tokens: 1234, output_tokens: 1 } } }),
    ev("ping"),
    ...(thinking ? [ev("content_block_start", { index: 0, content_block: { type: "thinking", thinking: "" } }), ev("content_block_delta", { index: 0, delta: { type: "thinking_delta", thinking: SENTINEL } }), ev("content_block_stop", { index: 0 })] : []),
    ev("event_future_unknown_marker"),
    ev("content_block_start", { index: 1, content_block: { type: "text", text: "" } }),
    ev("content_block_delta", { index: 1, delta: { type: "text_delta", text: v.slice(0, half) } }),
    ev("content_block_delta", { index: 1, delta: { type: "text_delta", text: v.slice(half) } }),
    ev("content_block_stop", { index: 1 }),
  ];
  if (errorAt === "mid") parts.push(`event: error\ndata: ${JSON.stringify({ type: "error", error: { type: "overloaded_error", message: SENTINEL_TEXT } })}\n\n`);
  if (stopReason !== undefined) parts.push(ev("message_delta", { delta: { stop_reason: stopReason, stop_sequence: null }, usage }));
  if (stop) parts.push(ev("message_stop"));
  return parts.join("");
}
// 실제 SSE 에는 event 줄이 있다. 위 ev() 는 data.type 만 쓰므로 event 줄을 맞춘다.
const sseWire = (text) => text.replace(/event: event_future_unknown_marker\ndata: \{"type":"event_future_unknown_marker"\}\n\n/, 'event: future_thing\ndata: {"type":"future_thing","x":1}\n\n');

async function run(env, apiRes) {
  const mf = makeFetch(apiRes);
  const result = await runAutoReviewCi({ repo: REPO, pr: 7, headSha: HEAD, baseSha: BASE, env: { ...WIF_ENV, ...env }, fetchImpl: mf.fetchImpl, git: fakeGit, policy: undefined });
  return { result, ...mf };
}
const withBytes = (text) => streamRes(streamOf(oneByteChunks(text)));

// ---- 설정 값 ----
await check("설정: 허용 값 4096·16000·32000 은 호출 1회로 진행한다", async () => {
  const r1 = await run({ AI_REVIEW_MAX_TOKENS: "4096" }, () => jsonRes({ model: "m", stop_reason: "end_turn", content: [{ type: "text", text: verdictJson() }], usage: { input_tokens: 1, output_tokens: 2 } }));
  assert.equal(r1.result.status, "COMPLETED");
  assert.equal(r1.apiCalls.length, 1);
  for (const v of ["16000", "32000"]) {
    const r = await run({ AI_REVIEW_MAX_TOKENS: v }, () => withBytes(sseWire(sseText())));
    assert.equal(r.result.status, "COMPLETED", v);
    assert.equal(r.apiCalls.length, 1, v);
    assert.equal(r.apiCalls[0].max_tokens, Number(v));
  }
});

await check("설정: 허용 밖 값은 인증 교환 전에 NOT_RUN 이고 호출 0회다", async () => {
  for (const v of ["8000", "16000K", "4096.0", "0", "abc", "16,000", "16000\n32000", "64000"]) {
    const r = await run({ AI_REVIEW_MAX_TOKENS: v }, () => {
      throw new Error("호출되면 안 된다");
    });
    assert.equal(r.result.status, "NOT_RUN", v);
    assert.match(r.result.reason, /AI_REVIEW_MAX_TOKENS/, v);
    assert.equal(r.calls.length, 0, `fetch 호출 0회 기대: ${v}`);
    assert.equal(r.result.api_calls, 0);
    assert.equal(r.result.output_cap.requested, null, v);
  }
});

await check("설정: 미설정·공백은 4096 이고 요청에 stream 필드가 없다", async () => {
  for (const env of [{}, { AI_REVIEW_MAX_TOKENS: "" }, { AI_REVIEW_MAX_TOKENS: "   " }]) {
    const r = await run(env, () => jsonRes({ model: "m", stop_reason: "end_turn", content: [{ type: "text", text: verdictJson() }], usage: { input_tokens: 1, output_tokens: 2 } }));
    assert.equal(r.result.status, "COMPLETED");
    assert.equal(r.apiCalls[0].max_tokens, 4096);
    assert.equal(Object.hasOwn(r.apiCalls[0], "stream"), false);
    assert.equal(r.result.output_cap.requested, 4096);
  }
});

await check("요청 모양: 4096 경로의 키 순서와 값은 이전과 같다(stream 없음, output_config 는 effort 가 있을 때만)", () => {
  const r = buildReviewRequest({ pr: 7, headSha: HEAD, files: [{ path: PATH, patch: "+x\n" }], model: "claude-test-model", effort: "medium", maxInputBytes: 200000, maxTokens: 4096, scope: null, purpose: null });
  assert.deepEqual(Object.keys(r.request), ["model", "max_tokens", "system", "messages", "output_config"]);
  const noEffort = buildReviewRequest({ pr: 7, headSha: HEAD, files: [{ path: PATH, patch: "+x\n" }], model: "claude-test-model", maxInputBytes: 200000, maxTokens: 4096 });
  assert.deepEqual(Object.keys(noEffort.request), ["model", "max_tokens", "system", "messages"]);
  const streamed = buildReviewRequest({ pr: 7, headSha: HEAD, files: [{ path: PATH, patch: "+x\n" }], model: "claude-test-model", effort: "medium", maxInputBytes: 200000, maxTokens: 16000, scope: null, purpose: null, stream: true });
  assert.equal(streamed.request.stream, true);
  assert.equal(streamed.request.max_tokens, 16000);
  assert.equal(Object.hasOwn(r.request, "stream"), false);
});

await check("요청 모양: 16000 경로는 stream true 를 보내고 호출은 정확히 1회다", async () => {
  const r = await run({ AI_REVIEW_MAX_TOKENS: "16000" }, () => withBytes(sseWire(sseText())));
  assert.equal(r.apiCalls[0].stream, true);
  assert.equal(r.apiCalls[0].max_tokens, 16000);
  assert.equal(r.apiCalls.length, 1);
});

// ---- SSE 해석 ----
await check("SSE: 정상 종료는 COMPLETED 이고 추론 토큰과 최종 답 토큰을 구분해 적는다", async () => {
  const r = await run({ AI_REVIEW_MAX_TOKENS: "16000" }, () => withBytes(sseWire(sseText())));
  assert.equal(r.result.status, "COMPLETED", r.result.reason);
  assert.equal(r.result.verdict, "MERGE_READY");
  assert.equal(r.result.usage.output_tokens, 500);
  assert.equal(r.result.reasoning.thinking_tokens, 300);
  assert.equal(r.result.reasoning.answer_tokens, 200);
  assert.equal(r.result.stop_reason, "end_turn");
  assert.equal(r.result.output_cap.requested, 16000);
  assert.ok(!JSON.stringify(r.result).includes(SENTINEL), "thinking 내용은 결과에 없어야 한다");
});

await check("SSE: 한 덩어리 전달과 한 바이트씩 전달은 조각 수만 다르고 결과가 같다(한글·이모지 포함)", async () => {
  const text = sseWire(sseText());
  // 본문에 한글과 이모지가 있어야 글자 경계 분할을 실제로 시험한다.
  assert.match(text, /[가-힣]/u);
  assert.match(text, /\p{Extended_Pictographic}/u);
  const wholeChunks = [Buffer.from(text, "utf8")];
  const byteChunks = oneByteChunks(text);
  assert.equal(wholeChunks.length, 1);
  assert.equal(byteChunks.length, Buffer.byteLength(text, "utf8"));
  const whole = await run({ AI_REVIEW_MAX_TOKENS: "32000" }, () => streamRes(streamOf(wholeChunks)));
  const bytes = await run({ AI_REVIEW_MAX_TOKENS: "32000" }, () => streamRes(streamOf(byteChunks)));
  const strip = (x) => ({ ...x, api_duration_ms: null });
  assert.deepEqual(strip(bytes.result), strip(whole.result));
  assert.equal(bytes.result.status, "COMPLETED");
});

await check("SSE: 토큰 구분 정보가 없으면 추론·최종 답 토큰은 UNKNOWN 으로 적는다", async () => {
  const r = await run({ AI_REVIEW_MAX_TOKENS: "16000" }, () => withBytes(sseWire(sseText({ usage: { output_tokens: 500 } }))));
  assert.equal(r.result.status, "COMPLETED");
  assert.equal(r.result.reasoning.thinking_tokens, null);
  assert.equal(r.result.reasoning.answer_tokens, null);
  const md = renderComment(r.result);
  assert.match(md, /- 추론 토큰: UNKNOWN/);
  assert.match(md, /- 최종 답 토큰: UNKNOWN/);
});

await check("SSE: error 이벤트면 ERROR, 부분 답은 판정에 쓰지 않고 호출 1회·받은 토큰을 남긴다", async () => {
  const r = await run({ AI_REVIEW_MAX_TOKENS: "16000" }, () => withBytes(sseWire(sseText({ errorAt: "mid", stop: false, stopReason: undefined }))));
  assert.equal(r.result.status, "ERROR");
  assert.match(r.result.reason, /응답이 중간에 끊김\(검수 미완료, 요금이 발생했을 수 있음\)/);
  assert.equal(r.result.verdict, null);
  assert.equal(r.result.findings, null);
  assert.equal(r.result.api_calls, 1);
  assert.equal(r.result.usage.input_tokens, 1234);
  assert.equal(r.apiCalls.length, 1);
  const out = JSON.stringify(r.result) + renderComment(r.result);
  assert.ok(!out.includes(SENTINEL_TEXT), "오류 원문이 결과에 실리면 안 된다");
  assert.ok(!out.includes(SENTINEL), "thinking 내용이 결과에 실리면 안 된다");
});

await check("SSE: message_stop 없이 끝나면 ERROR 다", async () => {
  const r = await run({ AI_REVIEW_MAX_TOKENS: "16000" }, () => withBytes(sseWire(sseText({ stop: false }))));
  assert.equal(r.result.status, "ERROR");
  assert.match(r.result.reason, /응답이 중간에 끊김/);
  assert.equal(r.result.verdict, null);
  assert.equal(r.result.stop_reason, "end_turn");
});

await check("SSE: 출력 상한 종료(max_tokens)는 ERROR 이고 종료 사유를 남긴다", async () => {
  const r = await run({ AI_REVIEW_MAX_TOKENS: "16000" }, () => withBytes(sseWire(sseText({ stopReason: "max_tokens", usage: { output_tokens: 16000, output_tokens_details: { thinking_tokens: 15000 } } }))));
  assert.equal(r.result.status, "ERROR");
  assert.match(r.result.reason, /출력 상한에 닿아 답이 잘림/);
  assert.equal(r.result.stop_reason, "max_tokens");
  assert.equal(r.result.reasoning.thinking_tokens, 15000);
  assert.equal(r.result.reasoning.answer_tokens, 1000);
  assert.equal(r.apiCalls.length, 1);
});

await check("SSE: 거절(refusal)은 ERROR 이고 종료 사유 refusal 을 남긴다", async () => {
  const r = await run({ AI_REVIEW_MAX_TOKENS: "16000" }, () => withBytes(sseWire(sseText({ stopReason: "refusal" }))));
  assert.equal(r.result.status, "ERROR");
  assert.match(r.result.reason, /거절/);
  assert.equal(r.result.stop_reason, "refusal");
});

await check("SSE: 시간 초과(TimeoutError)는 ERROR 이고 받은 토큰을 남긴다", async () => {
  const body = {
    getReader() {
      let sent = false;
      return {
        read: async () => {
          if (!sent) {
            sent = true;
            return { done: false, value: Uint8Array.from(Buffer.from(sseWire(sseText({ stop: false, stopReason: undefined })), "utf8")) };
          }
          const e = new Error("timeout");
          e.name = "TimeoutError";
          throw e;
        },
        cancel: async () => {},
      };
    },
  };
  const r = await run({ AI_REVIEW_MAX_TOKENS: "16000" }, () => ({ ok: true, status: 200, body, json: async () => ({}) }));
  assert.equal(r.result.status, "ERROR");
  assert.match(r.result.reason, /응답이 중간에 끊김/);
  assert.match(r.result.reason, /시간 초과/);
  assert.equal(r.result.usage.input_tokens, 1234);
  assert.equal(r.apiCalls.length, 1);
});

await check("SSE: 연결 끊김(읽기 실패)은 ERROR 다", async () => {
  const body = {
    getReader() {
      return { read: async () => { throw new Error("socket reset"); }, cancel: async () => {} };
    },
  };
  const r = await run({ AI_REVIEW_MAX_TOKENS: "32000" }, () => ({ ok: true, status: 200, body, json: async () => ({}) }));
  assert.equal(r.result.status, "ERROR");
  assert.match(r.result.reason, /연결 끊김/);
  assert.equal(r.apiCalls.length, 1);
});

await check("SSE: 받은 전체 크기 8MiB 초과면 ERROR 다", async () => {
  const big = new Uint8Array(9 * 1024 * 1024).fill(0x78);
  big[0] = 0x3a; // ':' 주석 줄로 시작
  const r = await run({ AI_REVIEW_MAX_TOKENS: "16000" }, () => streamRes(streamOf([big])));
  assert.equal(r.result.status, "ERROR");
  assert.match(r.result.reason, /크기 상한 초과/);
});

await check("SSE: 잘못된 JSON 데이터 줄은 ERROR 다(형식 오류)", async () => {
  const text = "event: message_start\ndata: {not json\n\n";
  const r = await run({ AI_REVIEW_MAX_TOKENS: "16000" }, () => withBytes(text));
  assert.equal(r.result.status, "ERROR");
  assert.match(r.result.reason, /형식 오류/);
});

await check("SSE: 도구 사용 블록이 섞이면 ERROR 다(텍스트 블록 1개 규칙 유지)", async () => {
  const text = sseWire(sseText()).replace('"type":"text","text":""', '"type":"tool_use","text":""');
  const r = await run({ AI_REVIEW_MAX_TOKENS: "16000" }, () => withBytes(text));
  assert.equal(r.result.status, "ERROR");
  assert.equal(r.result.verdict, null);
});

await check("SSE: HTTP 400 은 스트리밍 여부와 관계없이 JSON 오류 분류를 쓴다", async () => {
  const r = await run({ AI_REVIEW_MAX_TOKENS: "16000" }, () => ({ ok: false, status: 400, json: async () => ({ error: { message: "bad request" } }) }));
  assert.equal(r.result.status, "ERROR");
  assert.equal(r.result.failure.invariantKey, "auto-review:request:400");
  assert.equal(r.apiCalls.length, 1);
});

await check("SSE: readSseMessage 는 ping·주석·모르는 이벤트를 무시하고 content 를 비스트리밍 모양으로 모은다", async () => {
  const text = ": comment\n\n" + ev("ping") + ev("unknown_event", { a: 1 }) + ev("message_start", { message: { model: "m1", usage: { input_tokens: 3, output_tokens: 0 } } }) + ev("content_block_start", { index: 0, content_block: { type: "text", text: "" } }) + ev("content_block_delta", { index: 0, delta: { type: "text_delta", text: "가" } }) + ev("content_block_stop", { index: 0 }) + ev("message_delta", { delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } }) + ev("message_stop");
  const got = await readSseMessage(streamOf(oneByteChunks(text)));
  assert.equal(got.ok, true);
  assert.deepEqual(got.message.content, [{ type: "text", text: "가" }]);
  assert.equal(got.message.model, "m1");
  assert.equal(got.message.stop_reason, "end_turn");
  assert.equal(got.message.usage.output_tokens, 2);
});

// ---- 기록 ----
await check("기록: 코멘트에 출력 상한·종료 사유·추론·최종 답 토큰 줄이 있고 워크플로가 읽는 줄 형식은 그대로다", async () => {
  const r = await run({ AI_REVIEW_MAX_TOKENS: "16000" }, () => withBytes(sseWire(sseText())));
  const md = renderComment(r.result);
  assert.match(md, /^<!-- auto-review-advisory head=a{40} -->\n/);
  assert.match(md, /^- 상태: COMPLETED /m);
  assert.match(md, /^- verdict: MERGE_READY$/m);
  assert.match(md, /^- 요청 모델: `claude-test-model`$/m);
  assert.match(md, /^- 출력 상한: 요청 16000$/m);
  assert.match(md, /^- 종료 사유: end_turn$/m);
  assert.match(md, /^- 추론 토큰: 300$/m);
  assert.match(md, /^- 최종 답 토큰: 200$/m);
});

await check("기록: 4096 경로 코멘트도 같은 줄을 적고 값이 없으면 UNKNOWN 이다", async () => {
  const r = await run({}, () => jsonRes({ model: "m", stop_reason: "end_turn", content: [{ type: "text", text: verdictJson() }], usage: { input_tokens: 1, output_tokens: 2 } }));
  const md = renderComment(r.result);
  assert.match(md, /^- 출력 상한: 요청 4096$/m);
  assert.match(md, /^- 추론 토큰: UNKNOWN$/m);
  const blocked = await run({ AI_REVIEW_MAX_TOKENS: "9" }, () => jsonRes({}));
  assert.match(renderComment(blocked.result), /^- 출력 상한: 요청 UNKNOWN$/m);
});

// ---- 워크플로: 상한만 바꿔 같은 HEAD 를 다시 유료 호출하지 못하게 run-name·concurrency 는 그대로 둔다 ----
const WF_CENTRAL = readFileSync(new URL("../.github/workflows/auto-review-central.yml", import.meta.url), "utf8");
const WF_ADVISORY = readFileSync(new URL("../.github/workflows/auto-review-advisory.yml", import.meta.url), "utf8");
await check("워크플로(중앙): run-name 과 concurrency 는 상한 입력을 넣지 않은 이전 형식 그대로다", () => {
  assert.ok(WF_CENTRAL.includes('run-name: "central:${{ inputs.repo }}#${{ inputs.pr }}@${{ inputs.head }}:${{ inputs.depth }}"'));
  assert.ok(WF_CENTRAL.includes("group: auto-review-central-${{ inputs.repo }}-${{ inputs.pr }}-${{ inputs.head }}"));
  assert.ok(WF_CENTRAL.includes("cancel-in-progress: false"));
  const keyLines = WF_CENTRAL.split("\n").filter((l) => l.startsWith("run-name") || l.includes("group:"));
  assert.equal(keyLines.some((l) => l.includes("max_output")), false);
});
await check("워크플로(중앙): max_output 선택지는 16000·32000 뿐이고 기본은 16000 이다", () => {
  assert.match(WF_CENTRAL, /max_output:\n[\s\S]*?default: "16000"\n\s+options:\n\s+- "16000"\n\s+- "32000"\n/);
});
await check("워크플로(중앙): 상한 env 는 deep 일 때만 입력값이고 light 는 4096 이다", () => {
  assert.ok(WF_CENTRAL.includes("AI_REVIEW_MAX_TOKENS: ${{ inputs.depth == 'deep' && inputs.max_output || '4096' }}"));
});
await check("워크플로(라벨): 어려운 검수 라벨은 vars 상한(기본 16000), 가벼운 라벨은 4096 이다", () => {
  assert.ok(WF_ADVISORY.includes("AI_REVIEW_MAX_TOKENS: ${{ github.event.label.name == 'ai-review-deep' && (vars.AI_REVIEW_DEEP_MAX_TOKENS || '16000') || '4096' }}"));
  assert.ok(WF_ADVISORY.includes("group: auto-review-advisory-${{ github.event.pull_request.number }}"));
});
await check("워크플로: 두 job 의 timeout-minutes 는 20 이고 스트리밍 전체 제한(15분)보다 길다", () => {
  assert.equal((WF_CENTRAL.match(/timeout-minutes: 20/g) ?? []).length, 1);
  assert.equal((WF_ADVISORY.match(/timeout-minutes: 20/g) ?? []).length, 1);
  assert.ok(!WF_ADVISORY.includes("timeout-minutes: 10"));
  assert.ok(!WF_CENTRAL.includes("timeout-minutes: 10"));
});
await check("워크플로: 장기 API Key 를 읽지 않는다", () => {
  assert.doesNotMatch(WF_CENTRAL + WF_ADVISORY, /ANTHROPIC_API_KEY/);
});

// ---- RPL-541 PR 923: SSE 이벤트 순서·형식 위반은 ERROR, 정상 순서는 통과 ----
const EV = (type, data = {}) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
const MSTART = EV("message_start", { message: { model: "m", usage: { input_tokens: 1, output_tokens: 0 } } });
const CBS = (i, type = "text") => EV("content_block_start", { index: i, content_block: { type, text: "" } });
const CBD = (i, delta) => EV("content_block_delta", { index: i, delta });
const TDELTA = (t = "x") => ({ type: "text_delta", text: t });
const CBT = (i) => EV("content_block_stop", { index: i });
const MDELTA = (sr = "end_turn") => EV("message_delta", { delta: { stop_reason: sr }, usage: { output_tokens: 5 } });
const MSTOP = EV("message_stop");
const VIOLATIONS = {
  "message_start 두 번": [MSTART + MSTART + CBS(0) + CBT(0) + MDELTA() + MSTOP, "ORDER"],
  "블록 시작이 message_start 보다 앞": [CBS(0) + MSTART + CBT(0) + MDELTA() + MSTOP, "ORDER"],
  "message_delta 뒤 블록 시작": [MSTART + MDELTA() + CBS(0) + CBT(0) + MSTOP, "ORDER"],
  "같은 index 두 번 시작": [MSTART + CBS(0) + CBS(0) + CBT(0) + MDELTA() + MSTOP, "ORDER"],
  "index 음수": [MSTART + CBS(-1) + CBT(-1) + MDELTA() + MSTOP, "MALFORMED"],
  "index 상한 초과(1001)": [MSTART + CBS(1001) + CBT(1001) + MDELTA() + MSTOP, "MALFORMED"],
  "시작 안 한 block 에 delta": [MSTART + CBD(0, TDELTA()) + MDELTA() + MSTOP, "ORDER"],
  "닫힌 block 에 delta": [MSTART + CBS(0) + CBT(0) + CBD(0, TDELTA()) + MDELTA() + MSTOP, "ORDER"],
  "thinking block 에 text_delta": [MSTART + CBS(0, "thinking") + CBD(0, TDELTA()) + CBT(0) + MDELTA() + MSTOP, "ORDER"],
  "시작 안 한 block 닫기": [MSTART + CBT(0) + MDELTA() + MSTOP, "ORDER"],
  "block 두 번 닫기": [MSTART + CBS(0) + CBT(0) + CBT(0) + MDELTA() + MSTOP, "ORDER"],
  "block 열린 채 message_delta": [MSTART + CBS(0) + MDELTA() + CBT(0) + MSTOP, "ORDER"],
  "stop_reason 없이 message_stop": [MSTART + CBS(0) + CBT(0) + EV("message_delta", { delta: {}, usage: {} }) + MSTOP, "ORDER"],
  "message_stop 뒤 블록 시작": [MSTART + CBS(0) + CBT(0) + MDELTA() + MSTOP + CBS(1) + CBT(1), "ORDER"],
  "message_stop 두 번": [MSTART + CBS(0) + CBT(0) + MDELTA() + MSTOP + MSTOP, "ORDER"],
  "message_stop 뒤 message_delta": [MSTART + CBS(0) + CBT(0) + MDELTA() + MSTOP + MDELTA(), "ORDER"],
  "content_block 없는 block_start": [MSTART + EV("content_block_start", { index: 0 }) + CBT(0) + MDELTA() + MSTOP, "MALFORMED"],
  "delta 없는 message_delta": [MSTART + CBS(0) + CBT(0) + EV("message_delta", { usage: { output_tokens: 1 } }) + MSTOP, "MALFORMED"],
  "data 가 객체가 아님": [MSTART + "event: ping\ndata: 5\n\n" + CBS(0) + CBT(0) + MDELTA() + MSTOP, "MALFORMED"],
  "message 없는 message_start": [EV("message_start", {}) + CBS(0) + CBT(0) + MDELTA() + MSTOP, "MALFORMED"],
  "delta 없는 content_block_delta": [MSTART + CBS(0) + EV("content_block_delta", { index: 0 }) + CBT(0) + MDELTA() + MSTOP, "MALFORMED"],
  "index 없는 content_block_stop": [MSTART + CBS(0) + EV("content_block_stop", {}) + MDELTA() + MSTOP, "MALFORMED"],
  "text 없는 text_delta": [MSTART + CBS(0) + EV("content_block_delta", { index: 0, delta: { type: "text_delta" } }) + CBT(0) + MDELTA() + MSTOP, "MALFORMED"],
  "문자열이 아닌 stop_reason": [MSTART + CBS(0) + CBT(0) + EV("message_delta", { delta: { stop_reason: 5 }, usage: {} }) + MSTOP, "MALFORMED"],
  "message_start 없이 시작": [CBS(0) + CBT(0) + MDELTA() + MSTOP, "ORDER"],
};
for (const [name, [text, kind]] of Object.entries(VIOLATIONS)) {
  await check(`SSE 위반 ERROR: ${name}`, async () => {
    const got = await readSseMessage(streamOf(oneByteChunks(text)));
    assert.equal(got.ok, false, name);
    assert.equal(got.kind, STREAM_KIND[kind], name);
  });
}

await check("SSE 정상: 여러 message_delta(누적 usage)와 max_tokens 종료는 순서 오류가 아니다", async () => {
  const got = await readSseMessage(streamOf(oneByteChunks(MSTART + CBS(0) + CBT(0) + MDELTA(null) + MDELTA("max_tokens") + MSTOP)));
  assert.equal(got.ok, true);
  assert.equal(got.message.stop_reason, "max_tokens");
  assert.equal(got.message.usage.output_tokens, 5);
});

await check("SSE 정상: thinking + text 블록, ping·모르는 이벤트 섞임, 한 바이트씩 나눔", async () => {
  const text = ": 주석\n\n" + EV("ping") + MSTART + EV("future_thing", { x: 1 }) + CBS(0, "thinking") + CBD(0, { type: "thinking_delta", thinking: "비밀" }) + CBT(0) + CBS(1) + CBD(1, TDELTA("가나다")) + EV("ping") + CBT(1) + MDELTA() + MSTOP;
  const got = await readSseMessage(streamOf(oneByteChunks(text)));
  assert.equal(got.ok, true, got.kind);
  assert.deepEqual(got.message.content, [{ type: "thinking" }, { type: "text", text: "가나다" }]);
  assert.equal(JSON.stringify(got.message).includes("비밀"), false);
});

// reader 획득·read 결과 실패는 구조화된 실패로 돌아온다(함수 밖으로 던지지 않는다).
await check("reader: getReader 가 던지면 연결 끊김 실패(예외 없음)", async () => {
  const got = await readSseMessage({ getReader() { throw new TypeError("locked"); } });
  assert.equal(got.ok, false);
  assert.equal(got.kind, STREAM_KIND.DISCONNECTED);
});
await check("reader: read() 가 값 없는 결과를 주면 연결 끊김 실패", async () => {
  const got = await readSseMessage({ getReader() { return { read: async () => undefined, cancel: async () => {} }; } });
  assert.equal(got.kind, STREAM_KIND.DISCONNECTED);
});
await check("reader: read() 가 Uint8Array 가 아닌 값을 주면 연결 끊김 실패", async () => {
  const got = await readSseMessage({ getReader() { return { read: async () => ({ done: false, value: "text" }), cancel: async () => {} }; } });
  assert.equal(got.kind, STREAM_KIND.DISCONNECTED);
});
await check("reader: getReader 실패가 runAutoReviewCi 에서 ERROR 1회 호출·코멘트 렌더링까지 간다", async () => {
  const r = await run({ AI_REVIEW_MAX_TOKENS: "16000" }, () => ({ ok: true, status: 200, body: { getReader() { throw new TypeError("locked"); } }, json: async () => ({}) }));
  assert.equal(r.result.status, "ERROR");
  assert.equal(r.result.api_calls, 1);
  assert.equal(r.apiCalls.length, 1);
  assert.match(r.result.reason, /연결 끊김/);
  assert.match(renderComment(r.result), /^- 상태: ERROR/m);
});
await check("기록: 응답 처리 중 예외 경로에도 종료 사유와 추론 토큰을 남긴다", async () => {
  const payload = {
    model: "m",
    stop_reason: "end_turn",
    usage: { input_tokens: 4, output_tokens: 5, output_tokens_details: { thinking_tokens: 2 } },
    get content() {
      throw new Error("시험용 예외");
    },
  };
  const r = await run({}, () => jsonRes(payload));
  assert.equal(r.result.status, "ERROR");
  assert.match(r.result.reason, /응답 처리 중 예외/);
  assert.equal(r.result.stop_reason, "end_turn");
  assert.equal(r.result.reasoning.thinking_tokens, 2);
  assert.equal(r.result.reasoning.answer_tokens, 3);
});

// ---- RPL-541 922 통합: 923 이 만든 결과 줄이 922 의 이전 검수 기준점 필터(워크플로의 실제 jq)를 깨지 않는다 ----
const PREV_FILTER = (() => {
  const m = /--jq '(\.\[\] \| select\(\.user\.login[^\n]*?)'\) \|\| rows=""/.exec(WF_ADVISORY);
  assert.ok(m, "prev 기준점 jq 필터를 워크플로에서 찾지 못함");
  return m[1];
})();
const prevRows = (bodies) =>
  execFileSync("jq", ["-r", PREV_FILTER], {
    input: JSON.stringify(bodies.map((b, i) => ({ id: i + 1, user: { login: "github-actions[bot]" }, body: b }))),
    env: { ...process.env, AI_REVIEW_MODEL: "claude-test-model" },
    encoding: "utf8",
  }).trim();
const MB = "c".repeat(40);
const gitWithBase = (args) => (args[0] === "merge-base" ? `${MB}\n` : fakeGit(args));
async function runMb(env, apiRes) {
  const mf = makeFetch(apiRes);
  const result = await runAutoReviewCi({ repo: REPO, pr: 7, headSha: HEAD, baseSha: BASE, env: { ...WIF_ENV, ...env }, fetchImpl: mf.fetchImpl, git: gitWithBase });
  return { result, ...mf };
}
await check("922 기준점 통합: 스트리밍 COMPLETED 코멘트는 기준점으로 인정되고 새 줄이 형식을 깨지 않는다", async () => {
  const r = await runMb({ AI_REVIEW_MAX_TOKENS: "16000" }, () => withBytes(sseWire(sseText())));
  assert.equal(r.result.status, "COMPLETED", r.result.reason);
  const md = renderComment(r.result);
  assert.equal(prevRows([md]), `1 ${HEAD} ${MB}`);
  const errOne = await runMb({ AI_REVIEW_MAX_TOKENS: "16000" }, () => withBytes(sseWire(sseText({ stopReason: "max_tokens" }))));
  assert.equal(prevRows([renderComment(errOne.result), md]), `2 ${HEAD} ${MB}`);
});
await check("922 기준점 통합: 출력 상한 잘림·스트림 끊김·순서 오류 ERROR 는 기준점으로 인정되지 않는다", async () => {
  const cases = [
    sseWire(sseText({ stopReason: "max_tokens" })),
    sseWire(sseText({ errorAt: "mid", stop: false, stopReason: undefined })),
    sseWire(sseText({ stop: false })),
    MSTART + CBS(0) + MDELTA() + CBT(0) + MSTOP,
  ];
  for (const text of cases) {
    const r = await runMb({ AI_REVIEW_MAX_TOKENS: "16000" }, () => withBytes(text));
    assert.equal(r.result.status, "ERROR");
    assert.equal(prevRows([renderComment(r.result)]), "");
  }
});

// ---- RPL-541 PR 923 재검수: event 줄과 JSON type 이름 불일치, data 없는 이벤트, type 형식 ----
const VALID_STREAM = () => MSTART + CBS(0) + CBT(0) + MDELTA() + MSTOP;
const KNOWN8 = ["message_start", "content_block_start", "content_block_delta", "content_block_stop", "message_delta", "message_stop", "error", "ping"];
const NAMES9 = [...KNOWN8, "future_thing"];
const one = (eventLine, data) => readSseMessage(streamOf(oneByteChunks(`${eventLine === null ? "" : `event: ${eventLine}\n`}data: ${data}\n\n`)));
await check("이름×type 9x9: 서로 다른 쌍은 모두 이벤트 종류 불일치 ERROR(알려진 8종 + 모르는 이름)", async () => {
  for (const name of NAMES9) {
    for (const type of NAMES9) {
      if (name === type) continue;
      const got = await one(name, JSON.stringify({ type }));
      assert.equal(got.ok, false, `${name}/${type}`);
      assert.equal(got.kind, STREAM_KIND.KIND_MISMATCH, `${name}/${type}`);
    }
  }
});
await check("이름×type: 같은 쌍은 event 줄을 빼고 보낸 것과 같은 결과다(기존 동작 유지)", async () => {
  for (const name of NAMES9) {
    const same = await one(name, JSON.stringify({ type: name }));
    const bare = await one(null, JSON.stringify({ type: name }));
    assert.equal(same.ok, bare.ok, name);
    assert.equal(same.kind, bare.kind, name);
  }
});
await check("이벤트 종류 불일치: message_stop 뒤에도 적용된다(예: event ping + type error)", async () => {
  const got = await readSseMessage(streamOf(oneByteChunks(VALID_STREAM() + "event: ping\ndata: {\"type\":\"error\"}\n\n")));
  assert.equal(got.kind, STREAM_KIND.KIND_MISMATCH);
});
await check("이벤트 종류 불일치 사유에는 받은 이벤트 이름과 원문을 싣지 않는다", async () => {
  const got = await one("SENTINEL-NAME-0999", JSON.stringify({ type: "ping" }));
  assert.equal(got.kind, STREAM_KIND.KIND_MISMATCH);
  assert.equal(JSON.stringify(got).includes("SENTINEL-NAME-0999"), false);
});
await check("data 없는 알려진 이벤트(error 포함)는 형식 오류, data 없는 ping·모르는 이벤트는 무시", async () => {
  for (const name of ["error", "message_start", "content_block_delta", "message_stop"]) {
    const got = await readSseMessage(streamOf(oneByteChunks(`event: ${name}\n\n`)));
    assert.equal(got.kind, STREAM_KIND.MALFORMED, name);
  }
  const ignored = await readSseMessage(streamOf(oneByteChunks(VALID_STREAM() + "event: future_thing\n\n")));
  assert.equal(ignored.ok, true);
  const pingNoData = await readSseMessage(streamOf(oneByteChunks("event: ping\n\n" + VALID_STREAM())));
  assert.equal(pingNoData.ok, true);
  const tailNoData = await readSseMessage(streamOf(oneByteChunks(VALID_STREAM() + "event: message_start\n")));
  assert.equal(tailNoData.kind, STREAM_KIND.MALFORMED);
});
await check("type 형식: 이름도 type 도 없으면 형식 오류, type 이 문자열이 아니거나 빈 값이면 형식 오류", async () => {
  assert.equal((await readSseMessage(streamOf(oneByteChunks('data: {"x":1}\n\n')))).kind, STREAM_KIND.MALFORMED);
  assert.equal((await one("message_start", JSON.stringify({ type: 5 }))).kind, STREAM_KIND.MALFORMED);
  assert.equal((await one(null, JSON.stringify({ type: null }))).kind, STREAM_KIND.MALFORMED);
  assert.equal((await one(null, JSON.stringify({ type: "" }))).kind, STREAM_KIND.MALFORMED);
});
await check("정상 스트림 유지: event 줄이 없는 정상 스트림은 그대로 통과한다", async () => {
  const bare = VALID_STREAM().replace(/event: [^\n]*\n/g, "");
  const got = await readSseMessage(streamOf(oneByteChunks(bare)));
  assert.equal(got.ok, true, got.kind);
});
await check("922 기준점 통합(재검수): 정상 스트림 중간에 이벤트 종류 불일치를 끼우면 ERROR·호출 1회·기준점 불인정", async () => {
  const good = sseWire(sseText());
  const cut = good.indexOf("\n\n") + 2;
  const bad = good.slice(0, cut) + "event: error\ndata: {\"type\":\"ping\"}\n\n" + good.slice(cut);
  const ok = await runMb({ AI_REVIEW_MAX_TOKENS: "16000" }, () => withBytes(good));
  assert.equal(ok.result.status, "COMPLETED", ok.result.reason);
  assert.equal(prevRows([renderComment(ok.result)]), `1 ${HEAD} ${MB}`);
  const r = await runMb({ AI_REVIEW_MAX_TOKENS: "16000" }, () => withBytes(bad));
  assert.equal(r.result.status, "ERROR");
  assert.match(r.result.reason, /이벤트 종류 불일치/);
  assert.equal(r.result.api_calls, 1);
  assert.equal(r.apiCalls.length, 1);
  assert.equal(prevRows([renderComment(r.result)]), "");
});

// ---- RPL-541 PR 923 재검수(MAJOR-01·MINOR-01): 종료 사유는 한 번 정해지면 바뀌지 않고, 잘못된 UTF-8 은 형식 오류 ----
const msStartWith = (sr) => EV("message_start", { message: { model: "claude-observed-model", ...(sr === undefined ? {} : { stop_reason: sr }), usage: { input_tokens: 1234, output_tokens: 0 } } });
const mdWith = (sr, usage = { output_tokens: 500 }) => EV("message_delta", { delta: sr === undefined ? {} : { stop_reason: sr }, usage });
const streamText = (startSr, mdeltas) => msStartWith(startSr) + CBS(0) + CBD(0, TDELTA(verdictJson())) + CBT(0) + mdeltas.join("") + MSTOP;
const STOP_CASES = [
  { name: "max_tokens → end_turn", start: undefined, deltas: [mdWith("max_tokens"), mdWith("end_turn")], ok: false, stop: "max_tokens" },
  { name: "refusal → end_turn", start: undefined, deltas: [mdWith("refusal"), mdWith("end_turn")], ok: false, stop: "refusal" },
  { name: "end_turn → max_tokens", start: undefined, deltas: [mdWith("end_turn"), mdWith("max_tokens")], ok: false, stop: "end_turn" },
  { name: "max_tokens → null → end_turn", start: undefined, deltas: [mdWith("max_tokens"), mdWith(null), mdWith("end_turn")], ok: false, stop: "max_tokens" },
  { name: "message_start refusal → end_turn", start: "refusal", deltas: [mdWith("end_turn")], ok: false, stop: "refusal" },
  { name: "message_start end_turn, message_delta 없음", start: "end_turn", deltas: [], ok: false, stop: "end_turn" },
  { name: "message_start end_turn, message_delta null", start: "end_turn", deltas: [mdWith(null)], ok: false, stop: "end_turn" },
  { name: "message_start end_turn, usage 만 있는 message_delta", start: "end_turn", deltas: [mdWith(undefined, { output_tokens: 900 })], ok: false, stop: "end_turn" },
  { name: "message_start end_turn, message_delta end_turn", start: "end_turn", deltas: [mdWith("end_turn")], ok: true, stop: "end_turn" },
  { name: "null → end_turn", start: undefined, deltas: [mdWith(null), mdWith("end_turn")], ok: true, stop: "end_turn" },
  { name: "end_turn 반복", start: undefined, deltas: [mdWith("end_turn"), mdWith("end_turn")], ok: true, stop: "end_turn" },
  { name: "end_turn 뒤 usage 만", start: undefined, deltas: [mdWith("end_turn"), mdWith(undefined, { output_tokens: 900 })], ok: true, stop: "end_turn", out: 900 },
];
for (const c of STOP_CASES) {
  await check(`종료 사유 ${c.ok ? "정상" : "ERROR"}: ${c.name}`, async () => {
    const got = await readSseMessage(streamOf(oneByteChunks(streamText(c.start, c.deltas))));
    if (c.ok) {
      assert.equal(got.ok, true, got.kind);
      assert.equal(got.message.stop_reason, c.stop);
      if (c.out !== undefined) assert.equal(got.message.usage.output_tokens, c.out);
    } else {
      assert.equal(got.ok, false);
      assert.equal(got.kind, STREAM_KIND.ORDER);
      assert.equal(got.partial.stop_reason, c.stop);
    }
  });
}
for (const c of STOP_CASES.slice(0, 2)) {
  await check(`종료 사유 ERROR 전체 경로(COMPLETED·기준점 없음): ${c.name}`, async () => {
    const r = await runMb({ AI_REVIEW_MAX_TOKENS: "16000" }, () => streamRes(streamOf(oneByteChunks(streamText(c.start, c.deltas)))));
    assert.equal(r.result.status, "ERROR");
    assert.equal(r.result.verdict, null);
    assert.equal(r.result.api_calls, 1);
    assert.equal(r.apiCalls.length, 1);
    const md = renderComment(r.result);
    assert.equal(md.includes("COMPLETED"), false);
    assert.equal(md.includes("MERGE_READY"), false);
    assert.equal(prevRows([md]), "");
  });
}
const RAW_UTF8 = Buffer.from(streamText(undefined, [mdWith("end_turn")]), "utf8");
const insertByte = (buf, marker, byte) => {
  const i = buf.indexOf(Buffer.from(marker, "utf8"));
  assert.ok(i > 0, "시험 마커 없음");
  return Buffer.concat([buf.subarray(0, i), Buffer.from([byte]), buf.subarray(i)]);
};
await check("UTF-8: note 안의 잘못된 바이트(0xFF)는 형식 오류 ERROR, 호출 1회", async () => {
  const got = await readSseMessage(streamOf([insertByte(RAW_UTF8, "근거", 0xff)]));
  assert.equal(got.ok, false);
  assert.equal(got.kind, STREAM_KIND.MALFORMED);
  const r = await runMb({ AI_REVIEW_MAX_TOKENS: "16000" }, () => streamRes(streamOf([insertByte(RAW_UTF8, "근거", 0xff)])));
  assert.equal(r.result.status, "ERROR");
  assert.match(r.result.reason, /형식 오류/);
  assert.equal(r.apiCalls.length, 1);
});
await check("UTF-8: 스트림 끝에서 글자가 잘리면 형식 오류 ERROR(연결 끊김과 구분)", async () => {
  const cut = Buffer.concat([RAW_UTF8, Buffer.from([0xea, 0xb0])]);
  const got = await readSseMessage(streamOf([cut]));
  assert.equal(got.kind, STREAM_KIND.MALFORMED);
  const r = await runMb({ AI_REVIEW_MAX_TOKENS: "16000" }, () => streamRes(streamOf([cut])));
  assert.equal(r.result.status, "ERROR");
  assert.match(r.result.reason, /형식 오류/);
  assert.equal(r.apiCalls.length, 1);
});
await check("UTF-8: 정상 다중 바이트 글자의 바이트 경계 분할은 허용한다", async () => {
  const got = await readSseMessage(streamOf(oneByteChunks(RAW_UTF8.toString("utf8"))));
  assert.equal(got.ok, true, got.kind);
});

console.log(`\n${passed} 개 시험 통과(워크플로 포함)`);
