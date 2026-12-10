// 테스트용 가짜 DynamoDB 클라이언트 (RPL-448). 메모리 Map 기반이며 AWS를 호출하지 않는다.
// 지원: Get/Put/Update/Delete/Query(GSI 등치 조회, Limit). 조건식은 attribute_exists / attribute_not_exists 와 AND 만 구현한다.
// 그 밖의 조건식은 던져서 테스트가 조용히 통과하지 않게 한다.
// send()의 조건 검사와 쓰기는 await 없이 한 동기 구간에서 끝나므로 동시 호출도 원자적으로 처리된다.

export class GetCommand { constructor(input) { this.input = input; } }
export class PutCommand { constructor(input) { this.input = input; } }
export class UpdateCommand { constructor(input) { this.input = input; } }
export class DeleteCommand { constructor(input) { this.input = input; } }
export class QueryCommand { constructor(input) { this.input = input; } }
export const commands = { GetCommand, PutCommand, UpdateCommand, DeleteCommand, QueryCommand };

export function createFakeDynamo() {
  // key: `${TableName}|${키 JSON}`  value: item (깊은 복사 저장)
  const tables = new Map();
  const table = (name) => {
    if (!tables.has(name)) tables.set(name, new Map());
    return tables.get(name);
  };
  const keyOf = (Key) => JSON.stringify(Object.keys(Key).sort().map((k) => [k, Key[k]]));
  const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));

  function evalCondition(expr, item, names) {
    if (!expr) return true;
    const parts = expr.split(/\s+AND\s+/);
    return parts.every((part) => {
      const m = part.match(/^(attribute_exists|attribute_not_exists)\((#\w+)\)$/);
      if (!m) throw new Error(`fake-dynamo: 지원하지 않는 조건식 ${part}`);
      const attr = names[m[2]];
      const exists = item !== undefined && item[attr] !== undefined;
      return m[1] === "attribute_exists" ? exists : !exists;
    });
  }

  const client = {
    // 호출 기록(테스트가 원문 노출 여부를 볼 수 있게 한다).
    calls: [],
    async send(command) {
      const name = command.constructor.name;
      const input = command.input;
      client.calls.push(name);
      const t = table(input.TableName);
      if (command instanceof GetCommand) {
        if (input.ConsistentRead !== true) throw new Error("fake-dynamo: 모든 GetCommand는 ConsistentRead: true여야 한다");
        const item = t.get(keyOf(input.Key));
        return { Item: clone(item) };
      }
      if (command instanceof PutCommand) {
        t.set(keyOf({ pk: input.Item.pk }), clone(input.Item));
        return {};
      }
      if (command instanceof UpdateCommand) {
        const k = keyOf(input.Key);
        const existing = t.get(k);
        const names = input.ExpressionAttributeNames ?? {};
        if (!evalCondition(input.ConditionExpression, existing, names)) {
          const err = new Error("The conditional request failed");
          err.name = "ConditionalCheckFailedException";
          throw err;
        }
        const m = input.UpdateExpression.match(/^SET (#\w+) = (:\w+)$/);
        if (!m) throw new Error(`fake-dynamo: 지원하지 않는 갱신식 ${input.UpdateExpression}`);
        const next = { ...(clone(existing) ?? { ...input.Key }) };
        next[names[m[1]]] = input.ExpressionAttributeValues[m[2]];
        t.set(k, next);
        return {};
      }
      if (command instanceof DeleteCommand) {
        t.delete(keyOf(input.Key));
        return {};
      }
      if (command instanceof QueryCommand) {
        if (input.ConsistentRead) throw new Error("fake-dynamo: GSI는 ConsistentRead를 받지 않는다");
        const m = input.KeyConditionExpression.match(/^(#\w+) = (:\w+)$/);
        if (!m) throw new Error(`fake-dynamo: 지원하지 않는 질의식 ${input.KeyConditionExpression}`);
        const attr = input.ExpressionAttributeNames[m[1]];
        const val = input.ExpressionAttributeValues[m[2]];
        const items = [...t.values()].filter((it) => it[attr] === val).map(clone);
        const limited = input.Limit ? items.slice(0, input.Limit) : items;
        return { Items: limited };
      }
      throw new Error("fake-dynamo: 알 수 없는 명령");
    },
  };
  return {
    client,
    /** 테이블 전체 항목(복사본). 원문 덤프 검사용. */
    dump() {
      const out = [];
      for (const [name, t] of tables) for (const [k, v] of t) out.push({ table: name, key: k, item: clone(v) });
      return out;
    },
    /** 테스트가 직접 항목을 넣는다(대조 케이스용). */
    rawPut(tableName, item) { const Key = item.pk !== undefined ? { pk: item.pk } : { accountId: item.accountId }; table(tableName).set(keyOf(Key), clone(item)); },
    rawDelete(tableName, Key) { table(tableName).delete(keyOf(Key)); },
    rawGet(tableName, Key) { return clone(table(tableName).get(keyOf(Key))); },
    tableNames() { return [...tables.keys()]; },
  };
}
