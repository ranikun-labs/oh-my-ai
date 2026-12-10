// oidc-provider Adapter의 DynamoDB 구현 (RPL-448, 계약 §4.7 "원문과 저장", "jti·원문", refresh §4.3).
//
// 해시 규칙:
//   - 해시 대상 모델은 AccessToken · RefreshToken · AuthorizationCode 뿐이다.
//   - 저장 키 pk = "<Model>#" + sha256hex(원문). 원문으로 조회하는 경로는 없다.
//   - payload.jti(원문과 같은 값)는 저장 전에 해시로 치환한다. find는 호출 인자의 원문을 jti로 복원해 돌려준다.
//   - Session·Grant·Interaction 등은 원문 키를 유지한다. findByUid/findByUserCode는 해시 모델에서 막는다.
//
// 읽기: 모든 GetCommand는 ConsistentRead: true. GSI 질의(revokeByGrantId, findByUid)는 DynamoDB가 강한 일관성 읽기를
//   허용하지 않는다(NOT_RUN 실측 대상). 그래서 새 요청의 거부는 GSI 결과에 기대지 않고 검증 단계의 grant 조회(verify-access)가 맡는다.
// 쓰기: consume은 조건부 UpdateCommand다. attribute_exists(pk) AND attribute_not_exists(consumed)로 두 요청 중 한쪽만 성공한다.
//   RefreshToken 소비에서 진 요청은 grant 전체 폐기 후 invalid_grant로 끝낸다(§4.3 6단계).
//
// AWS 클라이언트는 주입한다. client.send(command), commands = { GetCommand, PutCommand, UpdateCommand, DeleteCommand, QueryCommand }.
// 이 파일은 @aws-sdk를 import하지 않는다(SDK 의존은 배포 진입점에서 주입).
//
// 시각: 모든 시각은 서버 시계의 epoch 초다. now()를 주입해 테스트한다.
import crypto from "node:crypto";

export const HASHED_MODELS = Object.freeze(new Set(["AccessToken", "RefreshToken", "AuthorizationCode"]));
export const KIND_BY_MODEL = Object.freeze({
  AccessToken: "mcp-access",
  RefreshToken: "mcp-refresh",
  AuthorizationCode: "mcp-code",
});
// 레코드에 올리는 최상위 필드 (계약 §4.7 레코드 필드). 나머지는 payload 맵에 둔다.
const TOP_LEVEL_FIELDS = ["accountId", "clientId", "grantId", "resource", "scope"];

export function sha256Hex(value) {
  return crypto.createHash("sha256").update(String(value), "utf8").digest("hex");
}

/** 저장 키. 해시 대상 모델은 원문 대신 sha256(원문)을 쓴다. */
export function pkFor(model, id) {
  return HASHED_MODELS.has(model) ? `${model}#${sha256Hex(id)}` : `${model}#${id}`;
}

export class ConsumeConflictError extends Error {
  constructor() {
    super("이미 소비된 항목이다");
    this.name = "ConsumeConflictError";
    // oidc-provider가 invalid_grant(400)로 응답하도록 표시한다.
    this.error = "invalid_grant";
    this.statusCode = 400;
  }
}

export function createDynamoAdapterFactory({ client, commands, tableName, now = () => Math.floor(Date.now() / 1000) }) {
  if (!client || typeof client.send !== "function") throw new Error("DynamoDB 클라이언트 주입이 없다");
  for (const name of ["GetCommand", "PutCommand", "UpdateCommand", "DeleteCommand", "QueryCommand"]) {
    if (typeof commands?.[name] !== "function") throw new Error(`DynamoDB 명령 주입이 없다: ${name}`);
  }
  if (typeof tableName !== "string" || tableName === "") throw new Error("테이블 이름 주입이 없다");

  return function adapterFor(model) {
    return new DynamoAdapter({ model, client, commands, tableName, now });
  };
}

class DynamoAdapter {
  constructor({ model, client, commands, tableName, now }) {
    this.model = model;
    this.client = client;
    this.c = commands;
    this.tableName = tableName;
    this.now = now;
    this.hashed = HASHED_MODELS.has(model);
  }

  async send(command) {
    return this.client.send(command);
  }

  async upsert(id, payload, expiresIn) {
    const issuedAt = this.now();
    const stored = { ...payload };
    if (this.hashed && stored.jti === id) stored.jti = sha256Hex(id);

    const item = {
      pk: pkFor(this.model, id),
      model: this.model,
      payload: stored,
      issuedAt,
    };
    if (KIND_BY_MODEL[this.model]) item.kind = KIND_BY_MODEL[this.model];
    for (const field of TOP_LEVEL_FIELDS) {
      if (payload[field] !== undefined && (field !== "grantId" || this.model !== "Grant")) item[field] = payload[field];
    }
    // oidc-provider는 리소스를 aud에 둔다. 계약 필드 resource(MCP 리소스 식별자)로 옮긴다.
    if (this.model === "AccessToken" && payload.aud !== undefined) {
      item.resource = Array.isArray(payload.aud) ? payload.aud[0] : payload.aud;
    }
    if (payload.uid !== undefined) item.uid = payload.uid;
    if (payload.userCode !== undefined) item.userCode = payload.userCode;
    if (typeof expiresIn === "number") {
      item.expiresAt = issuedAt + expiresIn;
      item.ttl = item.expiresAt; // DynamoDB TTL은 정리용일 뿐 판정에 쓰지 않는다(§4.7).
    }
    await this.send(new this.c.PutCommand({ TableName: this.tableName, Item: item }));
  }

  async find(id) {
    const res = await this.send(new this.c.GetCommand({
      TableName: this.tableName,
      Key: { pk: pkFor(this.model, id) },
      ConsistentRead: true,
    }));
    const item = res?.Item;
    if (!item) return undefined;
    const payload = { ...item.payload };
    if (this.hashed && "jti" in payload) payload.jti = id; // 원문 복원은 반환값에만 쓴다.
    if (item.consumed !== undefined) payload.consumed = item.consumed;
    return payload;
  }

  async consume(id) {
    const pk = pkFor(this.model, id);
    try {
      await this.send(new this.c.UpdateCommand({
        TableName: this.tableName,
        Key: { pk },
        UpdateExpression: "SET #consumed = :now",
        ConditionExpression: "attribute_exists(#pk) AND attribute_not_exists(#consumed)",
        ExpressionAttributeNames: { "#pk": "pk", "#consumed": "consumed" },
        ExpressionAttributeValues: { ":now": this.now() },
      }));
    } catch (err) {
      if (err?.name !== "ConditionalCheckFailedException") throw err;
      // 소비 경쟁에서 진 요청. RefreshToken이면 family(grant) 전체를 폐기한다(§4.3 6단계).
      if (this.model === "RefreshToken") {
        const rec = await this.rawGet(pk);
        if (rec?.grantId) await this.revokeByGrantId(rec.grantId);
      }
      throw new ConsumeConflictError();
    }
  }

  async destroy(id) {
    await this.send(new this.c.DeleteCommand({ TableName: this.tableName, Key: { pk: pkFor(this.model, id) } }));
  }

  async revokeByGrantId(grantId) {
    // GSI grantId-index에는 grantId 속성이 있는 AccessToken·RefreshToken·AuthorizationCode 레코드만 든다.
    let startKey;
    do {
      const res = await this.send(new this.c.QueryCommand({
        TableName: this.tableName,
        IndexName: "grantId-index",
        KeyConditionExpression: "#g = :g",
        ExpressionAttributeNames: { "#g": "grantId" },
        ExpressionAttributeValues: { ":g": grantId },
        ExclusiveStartKey: startKey,
      }));
      for (const item of res?.Items ?? []) {
        await this.send(new this.c.DeleteCommand({ TableName: this.tableName, Key: { pk: item.pk } }));
      }
      startKey = res?.LastEvaluatedKey;
    } while (startKey);
    // grant 레코드 자체도 지운다. verify-access 3단계가 grant 부재를 거부 사유로 쓴다.
    await this.send(new this.c.DeleteCommand({ TableName: this.tableName, Key: { pk: pkFor("Grant", grantId) } }));
  }

  async findByUid(uid) {
    if (this.hashed) throw new Error("해시 모델은 findByUid를 지원하지 않는다");
    return this.findOneByIndex("uid-index", "uid", uid);
  }

  async findByUserCode(userCode) {
    if (this.hashed) throw new Error("해시 모델은 findByUserCode를 지원하지 않는다");
    return this.findOneByIndex("userCode-index", "userCode", userCode);
  }

  async findOneByIndex(indexName, attr, value) {
    const res = await this.send(new this.c.QueryCommand({
      TableName: this.tableName,
      IndexName: indexName,
      KeyConditionExpression: "#a = :v",
      ExpressionAttributeNames: { "#a": attr },
      ExpressionAttributeValues: { ":v": value },
      Limit: 1,
    }));
    const item = res?.Items?.[0];
    if (!item) return undefined;
    return { ...item.payload, ...(item.consumed !== undefined ? { consumed: item.consumed } : {}) };
  }

  async rawGet(pk) {
    const res = await this.send(new this.c.GetCommand({ TableName: this.tableName, Key: { pk }, ConsistentRead: true }));
    return res?.Item;
  }
}

/**
 * 검증 경로(MCP 리소스 서버)용 읽기 전용 저장소. 쓰기 명령을 갖지 않는다(§4.7 권한).
 * 모든 조회는 ConsistentRead이고, 실패는 그대로 던진다(verify-access가 503으로 닫는다).
 */
export function createDynamoReadStore({ client, commands, tableName, accountStatusTable }) {
  if (!client || typeof client.send !== "function") throw new Error("DynamoDB 클라이언트 주입이 없다");
  const get = async (table, key) => {
    const res = await client.send(new commands.GetCommand({ TableName: table, Key: key, ConsistentRead: true }));
    return res?.Item;
  };
  return {
    getAccessRecord: (accessHash) => get(tableName, { pk: `AccessToken#${accessHash}` }),
    getGrant: (grantId) => get(tableName, { pk: `Grant#${grantId}` }),
    getAccountStatus: (accountId) => get(accountStatusTable, { accountId }),
  };
}
