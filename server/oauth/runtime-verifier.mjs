// 런타임 DynamoDB 검증기 조립 (RPL-448 Lane C 후속). 설정이 모두 있을 때만 검증기를 돌려준다. 없으면 null(호출자가 500으로 닫는다).
//
// 필요한 환경변수(모두 비어 있지 않아야 한다):
//   OAUTH_TOKEN_TABLE: 토큰·grant 테이블 이름
//   OAUTH_ACCOUNT_STATUS_TABLE: 계정 상태 테이블 이름
//   OAUTH_RESOURCE_ID: MCP 리소스 식별자(https URL, MCP URL과 같다)
//
// SDK(@aws-sdk/client-dynamodb, @aws-sdk/lib-dynamodb 3.1188.0 고정)는 server/package.json의 명시 의존성이며, 파일럿 패키지에 함께 들어간다(런타임 내장 SDK에 기대지 않는다).
// 로드 실패·설정 누락은 모두 null이다. 설정 값과 오류 내용은 밖으로 내보내지 않는다.
import { createDynamoReadStore } from "./dynamo-adapter.mjs";
import { createAccessVerifier } from "./verify-access.mjs";
import { createRefusalLogger } from "./refusal-log.mjs";
import { MCP_SCOPE } from "./provider-config.mjs";


export async function defaultLoadSdk() {
  const ddb = await import("@aws-sdk/client-dynamodb");
  const lib = await import("@aws-sdk/lib-dynamodb");
  // D472-R9-m02: OAuth 쓰기(동의·Grant 백링크·토큰)는 SDK 자동 재시도 없이 1회만 보낸다(계약 (f) W 정의).
  // 재시도는 판정 시각을 바꾸므로 호출자가 다시 판정한다. 같은 클라이언트를 쓰는 Grant 백링크 경로도 포함한다.
  const client = lib.DynamoDBDocumentClient.from(new ddb.DynamoDBClient({ maxAttempts: 1 }));
  const commands = {
    GetCommand: lib.GetCommand, PutCommand: lib.PutCommand, UpdateCommand: lib.UpdateCommand, DeleteCommand: lib.DeleteCommand,
    QueryCommand: lib.QueryCommand, TransactWriteCommand: lib.TransactWriteCommand,
  };
  return { client, commands };
}

/**
 * @param {Record<string, string|undefined>} env
 * @param {{loadSdk?: () => Promise<{client: object, commands: object}>, now?: () => number}} [options]
 * @returns {Promise<((raw: string) => Promise<object>) | null>}
 */
export async function createRuntimeVerifier(env, { loadSdk = defaultLoadSdk, now } = {}) {
  const tableName = env.OAUTH_TOKEN_TABLE;
  const accountStatusTable = env.OAUTH_ACCOUNT_STATUS_TABLE;
  const resourceId = env.OAUTH_RESOURCE_ID;
  if (typeof tableName !== "string" || tableName.trim() === "") return null;
  if (typeof accountStatusTable !== "string" || accountStatusTable.trim() === "") return null;
  if (typeof resourceId !== "string" || !/^https:\/\/[^\s]+$/.test(resourceId)) return null;
  try {
    const { client, commands } = await loadSdk();
    const store = createDynamoReadStore({ client, commands, tableName, accountStatusTable });
    return createAccessVerifier({ store, resourceId, requiredScope: MCP_SCOPE, onRevokedRefusal: createRefusalLogger(), ...(now ? { now } : {}) });
  } catch {
    return null;
  }
}
