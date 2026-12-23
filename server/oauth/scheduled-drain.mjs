// RPL-448 M-20: RevokeRetry 표식 자동 발견과 예약 실행(계약 §17.2.c.1, 승인 조건 a–h).
//
// 흐름:
//   1) 발견: sparse GSI revoke-retry-index(PK retryPending, SK nextAt)를 nextAt <= now 로 페이지 질의한다.
//      색인은 최종 일관성이라 후보만 준다. 판정에는 쓰지 않는다.
//   2) 판정: 후보마다 원본 표식을 ConsistentRead로 다시 읽는다(drainRevokeRetries). 없으면 absent, 시각 전이면 deferred.
//   3) 처리: grant 폐기를 조건부로 확정하고 토큰을 정리한 뒤 표식을 지운다. 실패하면 표식을 남긴다.
//   4) 상한: 실행당 최대 50건, 실행 시간 20초, 쓰기 10건/초(최근 1초 슬라이딩 창). 넘으면 남은 후보는 다음 실행으로 미룬다.
//      한 표식의 토큰 정리는 100개씩 나눠 하고 다음 표식에 차례를 넘긴다. 남은 정리는 저장한 위치부터 이어 간다.
//      그래서 기록이 많은 표식이 앞에 있어도 뒤의 Grant 폐기를 막지 않는다.
//      스로틀이 나면 그 자리에서 멈추고 남은 후보를 미룬다.
//
// 진입: 예약 이벤트 모양({source: "aws.scheduler", task: "revoke-retry-drain"})만 이 분기로 간다.
//   판정 코드는 scheduled-event.mjs에 있다. HTTP(Function URL) 이벤트 모양(requestContext·rawPath 등)은 예약 필드가 있어도 이 분기에 도달하지 않는다.
//
// AWS를 직접 부르지 않는다. client·commands·시계·sleep·log는 모두 주입한다.
// Lambda 진입점(lambda-handler.mjs)이 이 모듈을 부른다. 기본 꺼짐(OAUTH_REVOKE_RETRY_ENABLED)이다.
import {
  drainRevokeRetries, errorNameOf, isThrottleLike, RunBudgetExceeded, THROTTLE_NAMES,
  REVOKE_RETRY_INDEX, REVOKE_RETRY_PENDING, REVOKE_RETRY_STUCK_ATTEMPTS,
} from "./dynamo-adapter.mjs";

export { SCHEDULED_SOURCE, SCHEDULED_TASK, isScheduledRevokeRetryEvent, withRevokeRetryScheduler } from "./scheduled-event.mjs";

// 실행 상한(계약 §17.2.c.1 c). 쓰기 속도는 테이블 상한 20 WRU/s의 절반이다.
export const RUN_LIMITS = Object.freeze({ maxCandidates: 50, deadlineMs: 20000, writesPerSecond: 10, pageSize: 50 });

// 한 표식이 차례마다 확인하는 토큰 수.
const CLEANUP_ROWS_PER_TURN = 100;
// 실행 시간 끝에서 진행 위치를 저장하려고 남겨 두는 시간. 쓰기 속도 한도의 창(1초)만큼 기다려도 상한 안에 저장할 수 있다.
const POSTPONE_RESERVE_MS = 1000;

const PK_PREFIX = "RevokeRetry#";
/**
 * 쓰기 속도 게이트. 최근 1초 안의 쓰기 수가 perSecond를 넘지 않게 기다린다.
 * 기다리면 실행 마감(deadlineMs, 절대 시각)을 넘는 경우 RunBudgetExceeded를 던진다.
 * final 쓰기(마감 때 진행 위치 저장 1건)는 마감 때문에 거절하지 않는다. 속도 한도는 똑같이 지키므로 최대 1초를 기다린다.
 */
export function createWriteGate({ perSecond, nowMs, sleep, deadlineMs }) {
  const recent = [];
  return async function writeGate({ final = false } = {}) {
    // 마감 시각에 이미 도달했으면 기다릴 것도 없이 멈춘다(맨 앞 검사).
    if (!final && nowMs() >= deadlineMs) throw new RunBudgetExceeded("실행 마감 시각이 지났다");
    for (;;) {
      const t = nowMs();
      while (recent.length > 0 && t - recent[0] >= 1000) recent.shift();
      if (recent.length < perSecond) {
        recent.push(t);
        return;
      }
      const waitMs = recent[0] + 1000 - t;
      if (!final && t + waitMs > deadlineMs) throw new RunBudgetExceeded("쓰기 속도 한도 때문에 실행 시간 안에 기다릴 수 없다");
      await sleep(waitMs);
    }
  };
}

function checkLimits(lim) {
  for (const k of ["maxCandidates", "pageSize", "writesPerSecond"]) {
    if (!Number.isInteger(lim[k]) || lim[k] < 1) throw new Error(`${k}는 1 이상의 정수여야 한다`);
  }
  if (typeof lim.deadlineMs !== "number" || !(lim.deadlineMs >= 0)) throw new Error("deadlineMs는 0 이상이어야 한다");
}

/**
 * 예약 실행 1회. 표식을 색인으로 찾아 상한 안에서 drain한다. 요약을 돌려주고 구조화 로그 한 줄을 남긴다.
 * summary: { pages, candidates, processed, deferred, done, absent, failed, stuck, alarmFailed, throttled, raced, invalidScope, postponed, postponeFailed, lastError, stoppedBy }
 * postponed는 토큰 정리가 남아 위치를 저장하고 다음 실행으로 넘긴 표식 수다.
 */
export async function runRevokeRetryScheduled({
  client, commands, tableName,
  now = () => Math.floor(Date.now() / 1000),
  nowMs = () => Date.now(),
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  retry = {},
  backoff,
  stuckAttempts = REVOKE_RETRY_STUCK_ATTEMPTS,
  limits = {},
  log = (rec) => console.log(JSON.stringify(rec)),
}) {
  if (!client || typeof client.send !== "function") throw new Error("DynamoDB 클라이언트 주입이 없다");
  if (typeof commands?.QueryCommand !== "function") throw new Error("DynamoDB 명령 주입이 없다: QueryCommand");
  if (typeof tableName !== "string" || tableName === "") throw new Error("테이블 이름 주입이 없다");
  const lim = { ...RUN_LIMITS, ...limits };
  checkLimits(lim);

  const deadlineMs = nowMs() + Math.max(0, lim.deadlineMs - POSTPONE_RESERVE_MS);
  const summary = {
    pages: 0, candidates: 0, processed: 0, deferred: 0, done: 0, absent: 0, failed: 0,
    stuck: 0, alarmFailed: 0, throttled: 0, raced: 0,
    invalidScope: 0, postponed: 0, postponeFailed: 0, lastError: null, stoppedBy: null,
  };

  try {
    // 1) 발견: 색인을 페이지 단위로 읽는다. 상한에 닿거나 페이지가 끝나면 멈춘다.
    const seen = new Set();
    const pks = [];
    let startKey;
    while (pks.length < lim.maxCandidates) {
      if (nowMs() >= deadlineMs) { summary.stoppedBy = "deadline"; break; }
      let res;
      try {
        res = await client.send(new commands.QueryCommand({
          TableName: tableName,
          IndexName: REVOKE_RETRY_INDEX,
          KeyConditionExpression: "#rp = :p AND #nx <= :now",
          ExpressionAttributeNames: { "#rp": "retryPending", "#nx": "nextAt" },
          ExpressionAttributeValues: { ":p": REVOKE_RETRY_PENDING, ":now": now() },
          Limit: Math.min(lim.pageSize, lim.maxCandidates - pks.length),
          ExclusiveStartKey: startKey,
        }));
      } catch (err) {
        if (THROTTLE_NAMES.has(err?.name)) { summary.throttled += 1; summary.stoppedBy = "throttle"; break; }
        throw err;
      }
      summary.pages += 1;
      const items = res?.Items ?? [];
      for (const item of items) {
        const pk = String(item.pk ?? "");
        if (!pk.startsWith(PK_PREFIX) || seen.has(pk)) continue;
        seen.add(pk);
        if (pks.length < lim.maxCandidates) pks.push(pk);
      }
      startKey = res?.LastEvaluatedKey;
      if (!startKey || items.length === 0) break;
    }
    summary.candidates = pks.length;

    // 2) 처리: 후보를 하나씩 drain한다. 각 단계는 조건부·멱등이다. 색인 결과를 판정에 쓰지 않는다.
    const writeGate = createWriteGate({ perSecond: lim.writesPerSecond, nowMs, sleep, deadlineMs });
    const check = () => { if (nowMs() >= deadlineMs) throw new RunBudgetExceeded("실행 마감 시각이 지났다"); };
    const carry = new Map(); // 토큰 정리가 남아 이번 실행이 이어 갈 표식
    // 한 표식의 한 차례. waiting은 아직 차례가 오지 않은 후보 수다. 멈춰야 하면 stoppedBy를 채운다.
    const runTurn = async (grantId, waiting) => {
      const first = !carry.has(grantId);
      try {
        const s = await drainRevokeRetries({
          client, commands, tableName, grantIds: [grantId], limit: 1, now, retry, backoff, stuckAttempts, log, writeGate,
          turn: { rows: CLEANUP_ROWS_PER_TURN, check, carry },
        });
        summary.processed += s.examined;
        for (const k of ["done", "absent", "failed", "stuck", "alarmFailed", "deferred", "throttled", "raced", "invalidScope"]) summary[k] += s[k];
        if (s.lastError) summary.lastError = s.lastError;
        // 스로틀이 나면 이 실행은 여기서 멈추고 남은 후보는 다음 실행으로 미룬다.
        if (s.throttled > 0) {
          summary.stoppedBy = "throttle";
          summary.deferred += waiting;
        }
      } catch (err) {
        if (err instanceof RunBudgetExceeded) {
          summary.stoppedBy = "deadline";
          if (err.postponeError) { summary.postponeFailed += 1; summary.lastError = err.postponeError; }
          summary.deferred += waiting + (first && !carry.has(grantId) ? 1 : 0);
          return;
        }
        if (isThrottleLike(err)) {
          summary.throttled += 1;
          summary.stoppedBy = "throttle";
          summary.deferred += waiting + (first ? 1 : 0);
          return;
        }
        summary.lastError = errorNameOf(err);
        throw err; // 권한 거부 등 그 밖의 실패는 호출을 실패로 닫는다(Lambda Errors 알람이 잡는다).
      }
    };
    try {
      for (let i = 0; i < pks.length; i += 1) {
        if (summary.stoppedBy) { summary.deferred += pks.length; break; } // 발견 단계에서 멈췄다
        if (nowMs() >= deadlineMs) { summary.stoppedBy = "deadline"; summary.deferred += pks.length - i; break; }
        await runTurn(pks[i].slice(PK_PREFIX.length), pks.length - i - 1);
        if (summary.stoppedBy) break; // 남은 후보 수는 runTurn이 셌다
      }
      // 모든 후보가 한 차례씩 지난 뒤, 남은 시간에 정리가 남은 표식을 돌아가며 이어 간다.
      while (!summary.stoppedBy && carry.size > 0) {
        for (const grantId of [...carry.keys()]) {
          if (summary.stoppedBy) break;
          await runTurn(grantId, 0);
        }
      }
    } finally {
      summary.postponed = carry.size;
    }
  } finally {
    // 실행 요약 로그. 로그 쓰기 실패가 실행 결과를 바꾸지 않게 한다.
    try {
      log({
        level: "info",
        event: "revoke_retry_run",
        processed: summary.processed,
        deferred: summary.deferred,
        stuck: summary.stuck,
        alarmFailed: summary.alarmFailed,
        done: summary.done,
        absent: summary.absent,
        failed: summary.failed,
        throttled: summary.throttled,
        raced: summary.raced,
        invalidScope: summary.invalidScope,
        postponed: summary.postponed,
        postponeFailed: summary.postponeFailed,
        lastError: summary.lastError,
        candidates: summary.candidates,
        pages: summary.pages,
        stoppedBy: summary.stoppedBy,
        at: now(),
      });
    } catch {
      // 로그 실패는 집계에 넣지 않는다. 실행 결과와 무관한 관측 실패다.
    }
  }
  return summary;
}

// 함수 제한 시간에 걸려 도중에 끊기지 않도록 남겨 두는 시간. 진행 중인 저장소 호출과 요약 로그에 쓴다.
export const INVOCATION_RESERVE_MS = 2000;

/** 실행 마감. 상한(20초)과 "함수에 남은 시간 - 여유" 중 짧은 쪽이다. 남은 시간이 없으면 바로 멈추고 후보를 다음 실행으로 넘긴다. */
function deadlineFor(context, limitMs) {
  const left = typeof context?.getRemainingTimeInMillis === "function" ? context.getRemainingTimeInMillis() : NaN;
  if (!Number.isFinite(left)) return limitMs;
  return Math.max(0, Math.min(limitMs, left - INVOCATION_RESERVE_MS));
}

/** Lambda 핸들러에서 쓰는 예약 실행 함수를 만든다. 의존성은 모두 주입한다. 인자는 Lambda context다. */
export function createRevokeRetryDrain(deps) {
  const limits = { ...RUN_LIMITS, ...deps.limits };
  return (context) => runRevokeRetryScheduled({ ...deps, limits: { ...limits, deadlineMs: deadlineFor(context, limits.deadlineMs) } });
}
