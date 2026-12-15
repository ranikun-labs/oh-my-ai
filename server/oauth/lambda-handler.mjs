// OAuth Lambda 배포 진입점 (RPL-521). 핸들러 이름 server/oauth/lambda-handler.handler을 해석하게 하는 자리 표시자다.
// lambda-entry.mjs는 RPL-448 조립 브랜치가 고치므로 이 PR은 건드리지 않고, 기본 export는 별도 파일에 둔다.
// 서비스 조립(assembleOAuthLambda: Parameter 키 읽기, DynamoDB 클라이언트, 동의 저장소)은 아직 연결되지 않았다.
// 그래서 모든 요청을 503 OAuthUnavailable로 닫는다. 조립이 붙는 후속 PR에서 이 파일의 handler를 조립 결과로 바꾼다.
export const handler = async () => ({
  statusCode: 503,
  headers: { "content-type": "application/json", "cache-control": "no-store", "retry-after": "60" },
  body: JSON.stringify({ error: "OAuthUnavailable", error_description: "OAuth 서비스 연결이 아직 없다." }),
});
