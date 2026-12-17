#!/usr/bin/env node
// DynamoDB Local에 Identity·OAuth가 쓰는 테이블을 만든다 (RPL-547 LOCAL E2E).
// 정의는 저장소 코드·시험·Terraform에 있는 것을 그대로 옮겼다. 지어낸 정의는 없다. 출처는 각 항목 주석과 README 표를 본다.
// 사용: node tables.mjs <server 디렉터리(@aws-sdk/client-dynamodb가 설치된 oh-my-ai/server)>
// 환경: DDB_ENDPOINT(기본 http://127.0.0.1:18000). AWS 자격증명은 시험용 더미 값만 쓴다. 실제 AWS는 호출하지 않는다.
import { createRequire } from "node:module";
import path from "node:path";

const serverDir = path.resolve(process.argv[2] ?? "");
const require = createRequire(path.join(serverDir, "package.json"));
const { DynamoDBClient, CreateTableCommand, UpdateTimeToLiveCommand, ListTablesCommand } = require("@aws-sdk/client-dynamodb");

export const ENDPOINT = process.env.DDB_ENDPOINT ?? "http://127.0.0.1:18000";
// 테이블 이름 접두사. DEV의 `${env}-platform-<이름>` 규칙(platform-infra dynamodb-platform.tf:24,45,95)을 따른다.
export const PREFIX = process.env.LOCAL_TABLE_PREFIX ?? "local";
export const TABLES = Object.freeze({
  accountStatus: `${PREFIX}-platform-account-status`,
  handoff: `${PREFIX}-platform-identity-handoff`,
  oauthState: `${PREFIX}-platform-oauth-state`,
  identity: `${PREFIX}-platform-identity`,
});

const S = (name) => ({ AttributeName: name, AttributeType: "S" });
const N = (name) => ({ AttributeName: name, AttributeType: "N" });
const HASH = (name) => ({ AttributeName: name, KeyType: "HASH" });
const RANGE = (name) => ({ AttributeName: name, KeyType: "RANGE" });
const gsi = (IndexName, keys, ProjectionType) => ({ IndexName, KeySchema: keys, Projection: { ProjectionType } });

const DEFINITIONS = [
  {
    // 출처: platform-infra environments/dev/platform/dynamodb-platform.tf:23-42 (hash_key accountId, S).
    // OAuth 검증 경로의 읽기 키도 accountId다(oh-my-ai server/oauth/dynamo-adapter.mjs:538). 시험 코드: DynamoDbLocalIntegrationTest.java:80 createTable(STATUS,"accountId",null).
    TableName: TABLES.accountStatus,
    AttributeDefinitions: [S("accountId")],
    KeySchema: [HASH("accountId")],
  },
  {
    // 출처: dynamodb-platform.tf:44-62 (hash_key nonceHash, S, ttl 속성 TTL).
    TableName: TABLES.handoff,
    AttributeDefinitions: [S("nonceHash")],
    KeySchema: [HASH("nonceHash")],
    ttl: "ttl",
  },
  {
    // 출처: dynamodb-platform.tf:79-186. hash_key pk, GSI grantId-index(KEYS_ONLY)·uid-index(ALL)·userCode-index(ALL), M-20 revoke-retry-index
    // (retryPending S, nextAt N, KEYS_ONLY; m20_revoke_retry_enabled=true일 때의 정의. 켠 상태가 코드의 조회 경로를 전부 덮으므로 켠다), ttl 속성 TTL.
    // 동의 테이블(OAUTH_CONSENT_TABLE)은 oauth-lambda-deploy.sh:69 기본값이 이 oauth-state와 같은 이름이라 같은 테이블을 쓴다.
    TableName: TABLES.oauthState,
    AttributeDefinitions: [S("pk"), S("grantId"), S("uid"), S("userCode"), S("retryPending"), N("nextAt")],
    KeySchema: [HASH("pk")],
    GlobalSecondaryIndexes: [
      gsi("grantId-index", [HASH("grantId")], "KEYS_ONLY"),
      gsi("uid-index", [HASH("uid")], "ALL"),
      gsi("userCode-index", [HASH("userCode")], "ALL"),
      gsi("revoke-retry-index", [HASH("retryPending"), RANGE("nextAt")], "KEYS_ONLY"),
    ],
    ttl: "ttl",
  },
  {
    // 출처: platform-infra(feat/RPL-446-identity-lambda-dev-infra da117f1) environments/dev/identity-lambda/main.tf:59-89 (pk S, sk S, ttl 속성 TTL).
    // 시험 코드: DynamoDbLocalIntegrationTest.java:81 createTable(IDENTITY,"pk","sk"). 이 고정 SHA 조합의 앱은 이 테이블 이름을 설정으로 받지 않는다(README 알려진 간극 참고).
    TableName: TABLES.identity,
    AttributeDefinitions: [S("pk"), S("sk")],
    KeySchema: [HASH("pk"), RANGE("sk")],
    ttl: "ttl",
  },
];

export async function createTables() {
  const client = new DynamoDBClient({
    endpoint: ENDPOINT,
    region: "ap-northeast-2",
    credentials: { accessKeyId: "local", secretAccessKey: "local" },
    maxAttempts: 1,
  });
  const created = [];
  for (const { ttl, ...def } of DEFINITIONS) {
    await client.send(new CreateTableCommand({ ...def, BillingMode: "PAY_PER_REQUEST" }));
    if (ttl) {
      await client.send(new UpdateTimeToLiveCommand({ TableName: def.TableName, TimeToLiveSpecification: { Enabled: true, AttributeName: ttl } }));
    }
    created.push(def.TableName);
  }
  const listed = (await client.send(new ListTablesCommand({}))).TableNames ?? [];
  const missing = created.filter((n) => !listed.includes(n));
  if (missing.length > 0) throw new Error(`테이블이 목록에 없다: ${missing.join(",")}`);
  return created;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  createTables().then(
    (names) => console.log(`테이블 ${names.length}개 생성: ${names.join(", ")}`),
    (e) => { console.error(`테이블 생성 실패: ${e?.name ?? "Error"}: ${e?.message ?? ""}`); process.exit(1); },
  );
}
