// OAuth Lambda 배포 진입점 (RPL-521, RPL-448 조립 연결). 핸들러 이름 server/oauth/lambda-handler.handler을 해석한다.
// 환경변수(OAUTH_*)가 모두 있으면 콜드 스타트에 한 번만 조립(assembleOAuthLambda)하고, 이후 요청은 조립 결과로 위임한다.
// 설정이 없거나 조립이 실패하면 모든 요청을 503 OAuthUnavailable로 닫는다. 값과 오류 내용은 응답·로그에 넣지 않는다.
// 조립 실패는 캐시하지 않는다. 다음 요청이 다시 조립을 시도한다(일시 장애 뒤 자동 회복).
// 폐기 재처리 예약 이벤트는 HTTP 처리와 다른 분기로 받는다(RPL-448 M-20, 기본 꺼짐).
// 이 모듈의 정적 import는 의존성이 없는 clock-sync.mjs, init-warmup.mjs, scheduled-event.mjs뿐이다. 조립 모듈(oidc-provider 등 서버 의존성)은 설정이 갖춰진 뒤에야 동적으로 읽는다.
// 이렇게 해야 설정이 없을 때 서버 의존성 없이도 503을 돌려줄 수 있다(루트 CI 잡은 server/ 의존성을 설치하지 않는다).
import { createClockMonitor } from "./clock-sync.mjs";
import { warmUpInInit } from "./init-warmup.mjs";
import { REVOKE_RETRY_ENV_NAME, withRevokeRetryScheduler } from "./scheduled-event.mjs";

// 필수 환경변수 8개(assemble.mjs의 OAUTH_ENV_NAMES와 같은 이름). 전체 형식 검증은 조립 모듈이 한다.
const REQUIRED_ENV_NAMES = Object.freeze([
  "OAUTH_ISSUER", "OAUTH_RESOURCE_ID", "OAUTH_CLIENT_ID", "OAUTH_TOKEN_TABLE",
  "OAUTH_ACCOUNT_STATUS_TABLE", "OAUTH_CONSENT_TABLE", "OAUTH_PROVIDER_JWK_PARAM", "OAUTH_COOKIE_KEYS_PARAM",
]);
export function hasRequiredEnv(env) {
  return REQUIRED_ENV_NAMES.every((name) => typeof env?.[name] === "string" && env[name].trim() !== "");
}

// 조립은 동적으로 읽는다. 실패하면 호출자가 503으로 닫는다.
async function lazyAssemble(env, deps) {
  const { assembleOAuthLambda } = await import("./assemble.mjs");
  return assembleOAuthLambda(env, deps);
}

/**
 * PRM은 설정값만으로 만들 수 있으므로 조립(서버 의존성·Parameter Store)을 기다리지 않고 답한다 (RPL-547).
 * PRM이 아니거나 설정이 없거나 틀리면 null이고, 기존 조립 경로가 그대로 처리한다(503·403).
 */
async function answerWithoutAssembly(env, event) {
  if (!hasRequiredEnv(env ?? {})) return null;
  const { readOAuthCoreEnv } = await import("./env-core.mjs");
  const cfg = readOAuthCoreEnv(env);
  if (cfg === null || cfg.originInvalid) return null;
  const { answerProtectedResource } = await import("./lambda-entry.mjs");
  return answerProtectedResource(event, cfg);
}

const unavailable = () => ({
  statusCode: 503,
  headers: { "content-type": "application/json", "cache-control": "no-store", "referrer-policy": "no-referrer", "retry-after": "60" },
  body: JSON.stringify({ error: "OAuthUnavailable", error_description: "OAuth 서비스 연결이 아직 없다." }),
});

// Parameter Store 읽기(복호화). SDK가 없거나 로드에 실패하면 던진다(호출자가 503으로 닫는다).
export async function defaultLoadGetParameter() {
  const ssm = await import("@aws-sdk/client-ssm");
  const client = new ssm.SSMClient({});
  return async (name) => {
    const out = await client.send(new ssm.GetParameterCommand({ Name: name, WithDecryption: true }));
    return out?.Parameter?.Value;
  };
}

// 운영 의존성 묶음. syncState는 시계 판독기(clock-sync.mjs)를 쓴다. 판독기가 "unknown"이면 동의·발급·해제 쓰기가 거부된다(fail-closed).
// 로그인 의존성(핸드오프 소비·interaction 읽기·2단계)은 env에서 만든다(RPL-447 G1). 로그인 설정이 없으면 빈 채로 두고, 그 단계는 503이다.
export async function defaultLoadDeps(clock, env = {}) {
  const { defaultLoadSdk } = await import("./runtime-verifier.mjs");
  const sdk = await defaultLoadSdk();
  const getParameter = await defaultLoadGetParameter();
  return buildOAuthDeps(clock, env, { sdk, getParameter });
}

// env + SDK + Parameter 읽기 → 조립 의존성. defaultLoadDeps와 시험이 같은 함수를 쓴다(운영 조립 경로 한 곳).
export async function buildOAuthDeps(clock, env = {}, { sdk, getParameter }) {
  const { loginDepsFromEnv, disconnectDepsFromEnv } = await import("./assemble.mjs");
  const syncState = () => clock.state();
  const login = loginDepsFromEnv(env, { client: sdk.client, commands: sdk.commands, syncState });
  const disconnect = disconnectDepsFromEnv(env, { client: sdk.client, commands: sdk.commands });
  return { dynamoClient: sdk.client, commands: sdk.commands, getParameter, syncState, ...login, ...disconnect };
}

async function defaultLoadDrainSdk() {
  const { defaultLoadSdk } = await import("./runtime-verifier.mjs");
  return defaultLoadSdk();
}

const writeLog = (rec) => console.log(JSON.stringify(rec));

/**
 * 예약 폐기 재처리 1회(계약 §17.2.c.1). 토큰 테이블만 쓰므로 서비스 조립과 Parameter Store를 거치지 않는다.
 * 실패하면 던져서 Lambda 오류로 남긴다. SDK 오류 원문에는 ARN 등이 들어갈 수 있어 고정된 오류로 바꾸고, 로그에는 오류 이름만 남긴다.
 */
function createScheduledDrain({ env, loadDrainSdk, log }) {
  return async (context) => {
    if (env?.[REVOKE_RETRY_ENV_NAME] !== "true") {
      log({ level: "info", event: "revoke_retry_disabled" });
      return { status: "disabled" };
    }
    try {
      const { createRevokeRetryDrain } = await import("./scheduled-drain.mjs");
      const { client, commands } = await loadDrainSdk();
      return await createRevokeRetryDrain({ client, commands, tableName: env.OAUTH_TOKEN_TABLE, log })(context);
    } catch (err) {
      const name = err?.cause?.name ?? err?.name; // 읽기 실패는 저장소 오류로 감싸여 온다. 원래 이름을 남긴다.
      const errorName = /^[A-Za-z]{1,64}$/.test(name ?? "") ? name : "unknown";
      log({ level: "error", event: "revoke_retry_failed", errorName });
      throw new Error("revoke_retry_failed");
    }
  };
}

// 콜드 스타트에 한 번 만든다. 요청마다 beginInvocation으로 기준점을 다시 잡는다(동결된 실행 환경의 시간 공백을 역행·불연속으로 오판하지 않도록).
const clock = createClockMonitor();

/**
 * 콜드 스타트 한 번 조립 + 위임 진입점을 만든다.
 * @param {object} options
 * @param {Record<string, string|undefined>} options.env 환경변수(운영은 process.env)
 * @param {() => Promise<object>} options.loadDeps 조립 의존성을 만든다(테스트는 fake를 주입한다)
 * @param {() => Promise<{client: object, commands: object}>} [options.loadDrainSdk] 예약 폐기 재처리가 쓰는 저장소 SDK
 * @param {(rec: object) => void} [options.log] 예약 폐기 재처리의 구조화 로그
 */
export function createOAuthLambdaEntry({ env, loadDeps, assemble = lazyAssemble, clock = null, loadDrainSdk = defaultLoadDrainSdk, log = writeLog }) {
  let assembled = null; // 성공한 조립 결과(핸들러). 실패는 캐시하지 않는다.
  let inflight = null;
  const build = async () => {
    // 필수 설정이 빠지면 의존성을 만들지 않는다(AWS·서버 모듈 로드 없음). 형식 오류는 조립 모듈이 503으로 닫는다.
    if (!hasRequiredEnv(env ?? {})) return null;
    const deps = await loadDeps();
    const { handler, service } = await assemble(env, deps);
    // service가 없으면 실패 결과다(설정 오류의 503·403 등). 실패 결과는 캐시하지 않아 다음 요청이 다시 조립한다(D472-R9-m01).
    return { handler, cache: service !== null && service !== undefined };
  };
  // 조립을 한 번만 진행한다. 실패하면 null이고, 성공한 결과만 남긴다.
  const ensureAssembled = async () => {
    if (inflight === null) {
      inflight = build().then(
        (r) => { inflight = null; return r; },
        () => { inflight = null; return null; }, // 조립 실패: 503으로 닫고 다음 요청이 다시 시도한다
      );
    }
    const r = await inflight;
    if (r?.cache) assembled = r.handler;
    return r;
  };
  const httpHandler = async (event, context) => {
    clock?.beginInvocation(); // 요청마다 시계 기준점을 잡는다
    if (assembled === null) {
      const quick = await answerWithoutAssembly(env, event);
      if (quick !== null) return quick;
      const r = await ensureAssembled();
      if (r === null) return unavailable();
      return r.handler(event, context);
    }
    return assembled(event, context);
  };
  // 예약 이벤트 모양만 폐기 재처리로 가고, 그 밖의 모든 이벤트는 기존 HTTP 처리로 간다.
  const handler = withRevokeRetryScheduler(httpHandler, { runDrain: createScheduledDrain({ env, loadDrainSdk, log }) });
  handler.prepare = ensureAssembled; // 요청 없이 조립만 미리 한다(INIT 단계)
  return handler;
}

// 배포 진입점: process.env로 한 번 조립한다.
export const handler = createOAuthLambdaEntry({ env: process.env, loadDeps: () => defaultLoadDeps(clock, process.env), clock });
await warmUpInInit(process.env, handler.prepare);
