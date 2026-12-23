// 런타임 검증기에 필요한 설정 검사 (RPL-547). 의존성이 없다. 무거운 모듈을 읽기 전에 설정 오류를 먼저 걸러낸다.
// runtime-verifier.mjs와 MCP 진입점(src/lambda.mjs)이 같은 함수를 쓴다(판정 한 곳).

/** 검증기 설정을 읽는다. 하나라도 없거나 형식이 틀리면 null이다. 값은 밖으로 내보내지 않는다. */
export function readVerifierEnv(env) {
  const tableName = env?.OAUTH_TOKEN_TABLE;
  const accountStatusTable = env?.OAUTH_ACCOUNT_STATUS_TABLE;
  const resourceId = env?.OAUTH_RESOURCE_ID;
  if (typeof tableName !== "string" || tableName.trim() === "") return null;
  if (typeof accountStatusTable !== "string" || accountStatusTable.trim() === "") return null;
  if (typeof resourceId !== "string" || !/^https:\/\/[^\s]+$/.test(resourceId)) return null;
  return { tableName, accountStatusTable, resourceId };
}
