// OAuth 서비스 진입점 (RPL-448 h). 기동 키는 반드시 loadProviderKeys를 거친다.
// createProviderConfig는 로더를 거치지 않은 키를 거부하므로, 이 함수가 유일한 조립 경로다.
// 이 모듈은 AWS를 호출하지 않는다. DynamoDB 클라이언트·Parameter 읽기 함수는 모두 주입한다.
// 파일럿 Lambda 패키지(server/deploy/lambda-pilot.sh PACKAGE_PATHS)에 server/oauth를 포함한다(RPL-448 1차, 기능 스위치 기본 OFF).
import Provider from "oidc-provider";
import { loadProviderKeys } from "./keys.mjs";
import { createProviderConfig } from "./provider-config.mjs";
import { createDynamoAdapterFactory, createDynamoReadStore, runInRevocationScope, runInRotationScope } from "./dynamo-adapter.mjs";
import { createAccessVerifier } from "./verify-access.mjs";
import { onAuthorizationError, onGrantError } from "./refusal-log.mjs";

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
 * @param {object} deps
 * @param {(name: string) => Promise<string|undefined>} deps.getParameter Parameter Store 읽기(주입)
 * @param {{providerJwk: string, cookieKeys: string}} deps.names Parameter 이름(주입)
 * @param {string} deps.issuer 발급자 URL(배포 설정에서 받는다)
 * @param {Array<object>} deps.clients 정적 클라이언트 등록
 * @param {string} deps.resourceId MCP 리소스 식별자
 * @param {{client: object, commands: object, tableName: string, accountStatusTable: string}} deps.dynamo
 * @param {{hasExplicitConsent: Function}} deps.consent
 * @param {number|null} [deps.documentScopesSince] 문서 권한 기준 시각(RPL-633, 없으면 꺼짐)
 * @param {boolean} [deps.officialClients] 공식 앱 주소 등록 스위치(RPL-605, 없으면 꺼짐)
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
    documentScopes: typeof deps.documentScopesSince === "number", officialClients: deps.officialClients === true, clients: deps.clients, resourceId: deps.resourceId, keys, adapter: adapterFor, consent: deps.consent, accountStore: readStore, now, interactionBase: deps.interactionBase, authStartRecorder: deps.authStartRecorder,
  });
  const provider = new Provider(deps.issuer, config);
  // 라이브러리 거절(없는·이미 쓴 갱신 토큰, 클라이언트·범위·대상 불일치 등)을 고정 사유 한 줄로 남긴다. 응답은 바꾸지 않는다.
  provider.on("grant.error", (ctx, err) => onGrantError(ctx, err));
  // /authorize의 거절 화면은 HTML이라 본문에서 오류 코드를 읽지 못한다. 오류 코드만 요청 범위에 남겨 4xx 한 줄에 쓴다(RPL-605).
  provider.on("authorization.error", (ctx, err) => onAuthorizationError(ctx, err));
  const providerCallback = provider.callback();
  return {
    provider,
    // 요청마다 회전 범위를 연다(b). 서버 콜백은 반드시 이 함수를 거친다.
    // /revoke는 토큰 1개만 폐기하는 범위에서 실행한다(dynamo-adapter의 revokeByGrantId 참고).
    callback: (req, res) => {
      const run = () => runInRotationScope(() => providerCallback(req, res));
      return isRevocationPath(req.url) ? runInRevocationScope(run) : run();
    },
    verifyAccess: createAccessVerifier({ store: readStore, resourceId: deps.resourceId, requiredScope: "mcp:read", documentScopesSince: deps.documentScopesSince ?? null, now }),
  };
}
