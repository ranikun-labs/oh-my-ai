// 베타 테스트 전용 도우미 (RPL-464). 이 파일에는 test() 호출이 없다. 다른 beta 테스트가 import해서 쓴다.
//
// 목적: 공유 fake DynamoDB(server/test/oauth/fake-dynamo.mjs)는 숫자 비교 조건 "#x > :v"를 지원하지 않는다.
// 운영 DynamoDB는 지원하므로 베타 모듈은 "tokenExpiresAt > :at" 같은 조건을 그대로 쓴다.
// 이 도우미는 그 조건 절만 테스트 쪽 클라이언트에서 같은 동기 구간에 평가하고, 나머지 조건은 fake에 넘긴다.
//
// 원자성: fake의 send는 hook이 없으면 await 없이 끝까지 동기로 실행된다. 도우미도 평가와 쓰기를 한 동기 구간에서 한다.
// 한계: 이 도우미는 테스트용 에뮬레이션이다. 운영 DynamoDB 동작을 증명하지 않는다(NOT_RUN 항목).
import { assertExpressionRefs } from "./oauth/fake-dynamo.mjs";

export function installNumericConditions(fake) {
  const client = fake.client;
  // 베타 쓰기는 SDK 자동 재시도를 끈 클라이언트(maxAttempts 1)여야 한다(common.mjs verifyNoRetryClient). 테스트 기본값이며, 재시도 테스트는 이 값을 바꾼다.
  client.config = { maxAttempts: 1 };
  const original = client.send.bind(client);
  const NUMERIC = /^(#\w+) > (:\w+)$/;

  client.send = async function numericAwareSend(command) {
    const input = command?.input ?? {};
    // RPL-447 m1: 떼어내기 전에 원본 요청 전체를 먼저 검사한다. 숫자 절을 떼면 그 절의 자리표시자가 남지 않아 미사용 값이 가려진다.
    assertExpressionRefs({
      expressions: [input.UpdateExpression, input.ConditionExpression, input.KeyConditionExpression, input.FilterExpression, input.ProjectionExpression],
      names: input.ExpressionAttributeNames,
      values: input.ExpressionAttributeValues,
    });
    const expr = input.ConditionExpression;
    if (typeof expr !== "string" || !expr.includes(" > :") && !/^#\w+ > :/.test(expr)) {
      return original(command);
    }
    const names = input.ExpressionAttributeNames ?? {};
    const values = input.ExpressionAttributeValues ?? {};
    const parts = expr.split(/\s+AND\s+/);
    const numeric = parts.filter((p) => NUMERIC.test(p));
    const rest = parts.filter((p) => !NUMERIC.test(p));
    if (numeric.length === 0) return original(command);

    // 훅은 조건 평가 전에 한 번 부른다(DB가 조건을 평가하기 직전 시점과 같다). 그 뒤 원본 send에는 훅을 끄고 넘긴다.
    const hook = client.hook;
    if (typeof hook === "function") await hook(command.constructor.name, input);
    const key = input.Key ?? { pk: input.Item?.pk };
    const row = fake.rawGet(input.TableName, key);
    for (const p of numeric) {
      const [, a, v] = p.match(NUMERIC);
      const attr = names[a];
      const ok = row !== undefined && row[attr] !== undefined && row[attr] > values[v];
      if (!ok) {
        const err = new Error("The conditional request failed");
        err.name = "ConditionalCheckFailedException";
        throw err;
      }
    }
    const stripped = { ...input };
    if (rest.length === 0) delete stripped.ConditionExpression;
    else stripped.ConditionExpression = rest.join(" AND ");
    // RPL-447: 떼어낸 숫자 절에만 쓰인 이름·값 자리표시자는 fake의 식 엄격화(미사용 거부)에 걸리므로 함께 뺀다.
    // 남은 식에서 쓰는 자리표시자만 남긴다. 운영 요청의 형태는 바꾸지 않고 테스트 쪽 전달 형태만 맞춘다.
    const referenced = new Set([stripped.UpdateExpression, stripped.ConditionExpression, stripped.KeyConditionExpression, stripped.FilterExpression, stripped.ProjectionExpression]
      .flatMap((e) => (typeof e === "string" ? e.match(/[#:]\w+/g) ?? [] : [])));
    const keepOnly = (map) => Object.fromEntries(Object.entries(map).filter(([k]) => referenced.has(k)));
    if (stripped.ExpressionAttributeNames) {
      const kept = keepOnly(stripped.ExpressionAttributeNames);
      if (Object.keys(kept).length) stripped.ExpressionAttributeNames = kept; else delete stripped.ExpressionAttributeNames;
    }
    if (stripped.ExpressionAttributeValues) {
      const kept = keepOnly(stripped.ExpressionAttributeValues);
      if (Object.keys(kept).length) stripped.ExpressionAttributeValues = kept; else delete stripped.ExpressionAttributeValues;
    }
    const saved = client.hook;
    client.hook = null;
    try {
      return await original(new command.constructor(stripped));
    } finally {
      client.hook = saved;
    }
  };
  return fake;
}
