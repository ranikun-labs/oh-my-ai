// OAuth 서비스 진입점 (RPL-448 h). 기동 키는 반드시 loadProviderKeys를 거친다.
// createProviderConfig는 로더를 거치지 않은 키를 거부하므로, 이 함수가 유일한 조립 경로다.
// 이 모듈은 AWS를 호출하지 않는다. DynamoDB 클라이언트·Parameter 읽기 함수는 모두 주입한다.
// 파일럿 Lambda 패키지(server/deploy/lambda-pilot.sh PACKAGE_PATHS)에 server/oauth를 포함한다(RPL-448 1차, 기능 스위치 기본 OFF).
import Provider from "oidc-provider";
import { loadProviderKeys } from "./keys.mjs";
import { createProviderConfig } from "./provider-config.mjs";
import { createDynamoAdapterFactory, createDynamoReadStore, runInRotationScope } from "./dynamo-adapter.mjs";
import { createAccessVerifier } from "./verify-access.mjs";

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
  const adapterFor = createDynamoAdapterFactory({ client: deps.dynamo.client, commands: deps.dynamo.commands, tableName: deps.dynamo.tableName, now, grantBacklink: deps.grantBacklink ?? null, grantSeal: deps.grantSeal ?? null });
  const readStore = createDynamoReadStore({
    client: deps.dynamo.client, commands: deps.dynamo.commands, tableName: deps.dynamo.tableName, accountStatusTable: deps.dynamo.accountStatusTable,
  });
  const config = createProviderConfig({
    clients: deps.clients, resourceId: deps.resourceId, keys, adapter: adapterFor, consent: deps.consent, accountStore: readStore, now, interactionBase: deps.interactionBase, authStartRecorder: deps.authStartRecorder,
  });
  const provider = new Provider(deps.issuer, config);
  const providerCallback = provider.callback();
  return {
    provider,
    // 요청마다 회전 범위를 연다(b). 서버 콜백은 반드시 이 함수를 거친다.
    callback: (req, res) => runInRotationScope(() => providerCallback(req, res)),
    verifyAccess: createAccessVerifier({ store: readStore, resourceId: deps.resourceId, requiredScope: "mcp:read", now }),
  };
}
