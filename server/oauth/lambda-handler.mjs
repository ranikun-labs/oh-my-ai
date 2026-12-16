// OAuth Lambda 배포 진입점 (RPL-521, RPL-448 조립 연결). 핸들러 이름 server/oauth/lambda-handler.handler을 해석한다.
// 환경변수(OAUTH_*)가 모두 있으면 콜드 스타트에 한 번만 조립(assembleOAuthLambda)하고, 이후 요청은 조립 결과로 위임한다.
// 설정이 없거나 조립이 실패하면 모든 요청을 503 OAuthUnavailable로 닫는다. 값과 오류 내용은 응답·로그에 넣지 않는다.
// 조립 실패는 캐시하지 않는다. 다음 요청이 다시 조립을 시도한다(일시 장애 뒤 자동 회복).
import { assembleOAuthLambda, readOAuthEnv } from "./assemble.mjs";
import { defaultLoadSdk } from "./runtime-verifier.mjs";
import { createClockMonitor } from "./clock-sync.mjs";

const unavailable = () => ({
  statusCode: 503,
  headers: { "content-type": "application/json", "cache-control": "no-store", "retry-after": "60" },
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
export async function defaultLoadDeps(clock) {
  const sdk = await defaultLoadSdk();
  const getParameter = await defaultLoadGetParameter();
  return { dynamoClient: sdk.client, commands: sdk.commands, getParameter, syncState: () => clock.state() };
}

// 콜드 스타트에 한 번 만든다. 요청마다 beginInvocation으로 기준점을 다시 잡는다(동결된 실행 환경의 시간 공백을 역행·불연속으로 오판하지 않도록).
const clock = createClockMonitor();

/**
 * 콜드 스타트 한 번 조립 + 위임 진입점을 만든다.
 * @param {object} options
 * @param {Record<string, string|undefined>} options.env 환경변수(운영은 process.env)
 * @param {() => Promise<object>} options.loadDeps 조립 의존성을 만든다(테스트는 fake를 주입한다)
 */
export function createOAuthLambdaEntry({ env, loadDeps, assemble = assembleOAuthLambda, clock = null }) {
  let assembled = null; // 성공한 조립 결과(핸들러). 실패는 캐시하지 않는다.
  let inflight = null;
  const build = async () => {
    // 설정이 불완전하면 의존성을 만들지 않는다(AWS 호출 없음).
    if (readOAuthEnv(env ?? {}) === null) return null;
    const deps = await loadDeps();
    const { handler } = await assemble(env, deps);
    return handler;
  };
  return async function handler(event, context) {
    clock?.beginInvocation(); // 요청마다 시계 기준점을 잡는다
    if (assembled === null) {
      if (inflight === null) {
        inflight = build().then(
          (h) => { assembled = h; inflight = null; return h; },
          () => { inflight = null; return null; }, // 조립 실패: 503으로 닫고 다음 요청이 다시 시도한다
        );
      }
      const h = await inflight;
      if (h === null) return unavailable();
    }
    return assembled(event, context);
  };
}

// 배포 진입점: process.env로 한 번 조립한다.
export const handler = createOAuthLambdaEntry({ env: process.env, loadDeps: () => defaultLoadDeps(clock), clock });
