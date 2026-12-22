// OAuth 서비스 진입점 (RPL-448 h). 기동 키는 반드시 loadProviderKeys를 거친다.
// createProviderConfig는 로더를 거치지 않은 키를 거부하므로, 이 함수가 유일한 조립 경로다.
// 이 모듈은 AWS를 호출하지 않는다. DynamoDB 클라이언트·Parameter 읽기 함수는 모두 주입한다.
// 파일럿 Lambda 패키지(server/deploy/lambda-pilot.sh PACKAGE_PATHS)에 server/oauth를 포함한다(RPL-448 1차, 기능 스위치 기본 OFF).
import Provider from "oidc-provider";
import { loadProviderKeys } from "./keys.mjs";
import { createProviderConfig } from "./provider-config.mjs";
import { createDynamoAdapterFactory, createDynamoReadStore, observedRefreshMiss, runInRevocationScope, runInRotationScope, sha256Hex } from "./dynamo-adapter.mjs";
import { createAccessVerifier } from "./verify-access.mjs";
import { createRefusalLogger, REFRESH_REFUSAL_EVENT, REFRESH_REFUSAL_REASONS } from "./refusal-log.mjs";

const REVOCATION_PATH = "/revoke";

/**
 * /revoke 요청인지 판정한다. 대소문자·끝 슬래시·퍼센트 인코딩을 풀어서 비교한다.
 * 판정이 빗나가면 revocation 범위가 빠져 grant 전체가 폐기되므로(과다 폐기), 보수적으로 넓게 본다.
 */
export function isRevocationPath(rawUrl) {
  const pathPart = String(rawUrl ?? "").split("?")[0];
  let decoded;
  try { decoded = decodeURIComponent(pathPart); } catch { decoded = pathPart; }
  return decoded.toLowerCase().replace(/\/+$/, "") === REVOCATION_PATH;
}

/**
 * /token 갱신 거부를 기록한다(RPL-447). 라이브러리는 응답 상태·본문을 정한 뒤 grant.error를 알리므로 거부 결정은 이미 끝나 있다.
 * 리스너가 던지면 응답이 바뀔 수 있어 모든 오류를 삼킨다. 사유는 어댑터가 이미 읽은 사실만 쓴다(추가 조회 없음).
 */
function recordRefreshRefusals(provider, now) {
  const log = createRefusalLogger({ event: REFRESH_REFUSAL_EVENT, reasons: REFRESH_REFUSAL_REASONS });
  provider.on("grant.error", (ctx, err) => {
    try {
      if (err?.error !== "invalid_grant" || ctx?.oidc?.params?.grant_type !== "refresh_token") return;
      const miss = observedRefreshMiss();
      if (!miss) return;
      log({ reason: miss.reason, grantIdHash: miss.grantId ? sha256Hex(miss.grantId) : null, at: now() });
    } catch {
      // 기록 실패는 응답을 바꾸지 않는다.
    }
  });
}

/**
 * @param {object} deps
 * @param {(name: string) => Promise<string|undefined>} deps.getParameter Parameter Store 읽기(주입)
 * @param {{providerJwk: string, cookieKeys: string}} deps.names Parameter 이름(주입)
 * @param {string} deps.issuer 발급자 URL(배포 설정에서 받는다)
 * @param {Array<object>} deps.clients 정적 클라이언트 등록
 * @param {string} deps.resourceId MCP 리소스 식별자
 * @param {{client: object, commands: object, tableName: string, accountStatusTable: string}} deps.dynamo
 * @param {{hasExplicitConsent: Function}} deps.consent
 * @param {() => number} [deps.now]
 */
export async function createOAuthService(deps) {
  const now = deps.now ?? (() => Math.floor(Date.now() / 1000));
  if (typeof deps.issuer !== "string" || deps.issuer === "") throw new Error("issuer가 없다");
  const keys = await loadProviderKeys({ getParameter: deps.getParameter, names: deps.names });
  const adapterFor = createDynamoAdapterFactory({ client: deps.dynamo.client, commands: deps.dynamo.commands, tableName: deps.dynamo.tableName, now, grantBacklink: deps.grantBacklink ?? null, issueGuard: deps.issueGuard ?? null, grantSeal: deps.grantSeal ?? null });
  const readStore = createDynamoReadStore({
    client: deps.dynamo.client, commands: deps.dynamo.commands, tableName: deps.dynamo.tableName, accountStatusTable: deps.dynamo.accountStatusTable,
  });
  const config = createProviderConfig({
    clients: deps.clients, resourceId: deps.resourceId, keys, adapter: adapterFor, consent: deps.consent, accountStore: readStore, now, interactionBase: deps.interactionBase, authStartRecorder: deps.authStartRecorder,
  });
  const provider = new Provider(deps.issuer, config);
  recordRefreshRefusals(provider, now);
  const providerCallback = provider.callback();
  return {
    provider,
    // 요청마다 회전 범위를 연다(b). 서버 콜백은 반드시 이 함수를 거친다.
    // /revoke는 토큰 1개만 폐기하는 범위에서 실행한다(dynamo-adapter의 revokeByGrantId 참고).
    callback: (req, res) => {
      const run = () => runInRotationScope(() => providerCallback(req, res));
      return isRevocationPath(req.url) ? runInRevocationScope(run) : run();
    },
    verifyAccess: createAccessVerifier({ store: readStore, resourceId: deps.resourceId, requiredScope: "mcp:read", now, onRevokedRefusal: createRefusalLogger() }),
  };
}
