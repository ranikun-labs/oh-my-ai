// 테스트용 가짜 DynamoDB 클라이언트 (RPL-448). 메모리 Map 기반이며 AWS를 호출하지 않는다.
// 지원: Get/Put/Update/Delete/Query(GSI 등치 조회, Limit)/TransactWrite(all-or-nothing, ConditionCheck 포함).
// 조건식은 attribute_exists / attribute_not_exists, #x = :v, #x > :v, #x < :v 와 AND·단순 OR 만 구현한다. 그 밖의 조건식은 던진다.
// 비교(>, <)는 속성이 없으면 거짓이다. UpdateCommand가 ReturnValues: ALL_NEW면 갱신 뒤 항목을 Attributes로 돌려준다.
// 키 속성: pk, accountId, nonceHash 중 항목에 있는 것을 키로 쓴다(rawPut 세 번째 인자로 명시할 수 있다).
// 장애 주입:
//   client.hook(name, input): 매 명령 전에 호출된다. 지연(await sleep)이나 실패(throw)를 넣을 수 있다.
//   gsiLagMs: GSI 질의는 기록 후 이 시간(ms)이 지나야 보인다(GSI 지연 시뮬레이션). 기본 0.
// 명령 본체는 조건 검사와 쓰기를 await 없이 한 동기 구간에서 끝내므로 동시 호출도 원자적이다.

export class GetCommand { constructor(input) { this.input = input; } }
export class PutCommand { constructor(input) { this.input = input; } }
export class UpdateCommand { constructor(input) { this.input = input; } }
export class DeleteCommand { constructor(input) { this.input = input; } }
export class QueryCommand { constructor(input) { this.input = input; } }
export class TransactWriteCommand { constructor(input) { this.input = input; } }
export const commands = {
  GetCommand, PutCommand, UpdateCommand, DeleteCommand, QueryCommand, TransactWriteCommand,
};

export function createFakeDynamo({ gsiLagMs = 0 } = {}) {
  // key: `${TableName}|${키 JSON}` -> { item, writtenAt }
  const tables = new Map();
  const table = (name) => {
    if (!tables.has(name)) tables.set(name, new Map());
    return tables.get(name);
  };
  const keyOf = (Key) => JSON.stringify(Object.keys(Key).sort().map((k) => [k, Key[k]]));
  const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));

  // 지원: attribute_exists(#x), attribute_not_exists(#x), #x = :v (AND 로 잇는다). 그 밖은 던진다.
  function evalCondition(expr, item, names, values = {}) {
    if (!expr) return true;
    return expr.split(/\s+AND\s+/).every((part) => {
      // 바깥 괄호는 벗겨서 다시 평가한다. OR 한 쌍은 각 항을 다시 평가해 하나라도 참이면 참이다.
      if (part.startsWith("(") && part.endsWith(")")) return evalCondition(part.slice(1, -1), item, names, values);
      if (/\s+OR\s+/.test(part)) return part.split(/\s+OR\s+/).some((sub) => evalCondition(sub, item, names, values));
      const m = part.match(/^(attribute_exists|attribute_not_exists)\((#\w+)\)$/);
      if (m) {
        const attr = names[m[2]];
        const exists = item !== undefined && item[attr] !== undefined;
        return m[1] === "attribute_exists" ? exists : !exists;
      }
      const eq = part.match(/^(#\w+) = (:\w+)$/);
      if (eq) {
        const attr = names[eq[1]];
        return item !== undefined && item[attr] !== undefined && item[attr] === values[eq[2]];
      }
      const cmp = part.match(/^(#\w+) (>|<) (:\w+)$/);
      if (cmp) {
        const attr = names[cmp[1]];
        if (item === undefined || typeof item[attr] !== "number") return false;
        return cmp[2] === ">" ? item[attr] > values[cmp[3]] : item[attr] < values[cmp[3]];
      }
      throw new Error(`fake-dynamo: 지원하지 않는 조건식 ${part}`);
    });
  }

  function conditionalFail(message) {
    const err = new Error(message);
    err.name = "ConditionalCheckFailedException";
    return err;
  }

  // 한 쓰기 연산을 적용한다(검사는 호출 전에 끝낸다).
  function applyUpdate(t, input, existing) {
    const names = input.ExpressionAttributeNames ?? {};
    // SET 절만 지원한다. 쉼표로 나눈 "#x = :v" 항목을 순서대로 적용한다.
    // "SET ..." 와 선택적 " REMOVE #x" 만 지원한다. 둘 다 있으면 SET을 먼저 적용한다.
    const expr = input.UpdateExpression;
    const [setPart, removePart] = expr.startsWith("REMOVE ") ? [undefined, expr.slice("REMOVE ".length)] : expr.split(" REMOVE ");
    if (setPart !== undefined && !setPart.startsWith("SET ")) throw new Error(`fake-dynamo: 지원하지 않는 갱신식 ${input.UpdateExpression}`);
    const next = { ...(clone(existing) ?? { ...input.Key }) };
    if (setPart !== undefined) {
      for (const part of setPart.slice(4).split(/,\s*(?![^()]*\))/)) {
        const a = part.trim().match(/^(#\w+) = (:\w+)$/);
        if (a) {
          next[names[a[1]]] = input.ExpressionAttributeValues[a[2]];
          continue;
        }
        // "#x = if_not_exists(#x, :z) + :one" (버전 증가). 없으면 :z에서 시작한다.
        const inc = part.trim().match(/^(#\w+) = if_not_exists\((#\w+), (:\w+)\) \+ (:\w+)$/);
        if (!inc || inc[1] !== inc[2]) throw new Error(`fake-dynamo: 지원하지 않는 갱신식 ${part}`);
        const cur = next[names[inc[1]]];
        const base = cur === undefined ? input.ExpressionAttributeValues[inc[3]] : cur;
        next[names[inc[1]]] = base + input.ExpressionAttributeValues[inc[4]];
      }
    }
    if (removePart !== undefined) {
      if (!/^#\w+$/.test(removePart)) throw new Error(`fake-dynamo: 지원하지 않는 REMOVE ${removePart}`);
      delete next[names[removePart]];
    }
    return next;
  }

  const stamp = (t, k, item) => t.set(k, { item: clone(item), writtenAt: Date.now() });
  // 항목의 키 속성: pk → accountId → nonceHash 순으로 찾는다.
  const keyFromItem = (item) => (item.pk !== undefined ? { pk: item.pk } : item.accountId !== undefined ? { accountId: item.accountId } : { nonceHash: item.nonceHash });

  const client = {
    calls: [],
    hook: null,
    txConflictNext: 0,
    txThrottleNext: 0,
    async send(command) {
      const name = command.constructor.name;
      const input = command.input;
      client.calls.push(name);
      if (typeof client.hook === "function") await client.hook(name, input);
      if (command instanceof GetCommand) {
        if (input.ConsistentRead !== true) throw new Error("fake-dynamo: 모든 GetCommand는 ConsistentRead: true여야 한다");
        const rec = table(input.TableName).get(keyOf(input.Key));
        return { Item: clone(rec?.item) };
      }
      if (command instanceof PutCommand) {
        const t = table(input.TableName);
        const k = keyOf(keyFromItem(input.Item));
        if (input.ConditionExpression && !evalCondition(input.ConditionExpression, t.get(k)?.item, input.ExpressionAttributeNames ?? {}, input.ExpressionAttributeValues ?? {})) {
          throw conditionalFail("The conditional request failed");
        }
        stamp(t, k, input.Item);
        return {};
      }
      if (command instanceof UpdateCommand) {
        const t = table(input.TableName);
        const k = keyOf(input.Key);
        const existing = t.get(k)?.item;
        const names = input.ExpressionAttributeNames ?? {};
        if (!evalCondition(input.ConditionExpression, existing, names, input.ExpressionAttributeValues ?? {})) throw conditionalFail("The conditional request failed");
        const applied = applyUpdate(t, input, existing);
        stamp(t, k, applied);
        return input.ReturnValues === "ALL_NEW" ? { Attributes: clone(applied) } : {};
      }
      if (command instanceof DeleteCommand) {
        const dt = table(input.TableName);
        const dk = keyOf(input.Key);
        if (!evalCondition(input.ConditionExpression, dt.get(dk)?.item, input.ExpressionAttributeNames ?? {}, input.ExpressionAttributeValues ?? {})) {
          throw conditionalFail("The conditional request failed");
        }
        dt.delete(dk);
        return {};
      }
      if (command instanceof QueryCommand) {
        if (input.ConsistentRead) throw new Error("fake-dynamo: GSI 질의는 ConsistentRead를 쓸 수 없다");
        if (input.IndexName === "revoke-retry-index") {
          // sparse GSI(PK retryPending, SK nextAt, KEYS_ONLY). 조건: "#rp = :p AND #nx <= :now". 페이지는 Limit·ExclusiveStartKey.
          const m2 = input.KeyConditionExpression.match(/^(#\w+) = (:\w+) AND (#\w+) <= (:\w+)$/);
          if (!m2) throw new Error(`fake-dynamo: 지원하지 않는 색인 질의식 ${input.KeyConditionExpression}`);
          const names2 = input.ExpressionAttributeNames;
          const values2 = input.ExpressionAttributeValues;
          const pAttr = names2[m2[1]];
          const pVal = values2[m2[2]];
          const sAttr = names2[m2[3]];
          const sMax = values2[m2[4]];
          const visibleAt2 = Date.now() - gsiLagMs;
          const keyOfRec = (rec) => ({ pk: rec.item.pk, retryPending: rec.item.retryPending, nextAt: rec.item.nextAt });
          let rows = [...table(input.TableName).values()]
            .filter((rec) => rec.writtenAt <= visibleAt2 && rec.item[pAttr] === pVal && typeof rec.item[sAttr] === "number" && rec.item[sAttr] <= sMax)
            .map((rec) => ({ rec, k: keyOfRec(rec) }));
          // 정렬: SK 오름차순, 같으면 pk 오름차순
          rows.sort((a, b) => (a.k.nextAt - b.k.nextAt) || (a.k.pk < b.k.pk ? -1 : a.k.pk > b.k.pk ? 1 : 0));
          if (input.ExclusiveStartKey) {
            const s = input.ExclusiveStartKey;
            rows = rows.filter((r) => (r.k.nextAt > s.nextAt) || (r.k.nextAt === s.nextAt && r.k.pk > s.pk));
          }
          const page = input.Limit ? rows.slice(0, input.Limit) : rows;
          const more = input.Limit ? rows.length > input.Limit : false;
          const out = { Items: page.map((r) => clone(r.k)) };
          if (more && page.length > 0) out.LastEvaluatedKey = clone(page[page.length - 1].k);
          return out;
        }
        const m = input.KeyConditionExpression.match(/^(#\w+) = (:\w+)$/);
        if (!m) throw new Error(`fake-dynamo: 지원하지 않는 질의식 ${input.KeyConditionExpression}`);
        const attr = input.ExpressionAttributeNames[m[1]];
        const val = input.ExpressionAttributeValues[m[2]];
        const visibleAt = Date.now() - gsiLagMs;
        const items = [...table(input.TableName).values()]
          .filter((rec) => rec.writtenAt <= visibleAt && rec.item[attr] === val)
          .map((rec) => clone(rec.item));
        return { Items: input.Limit ? items.slice(0, input.Limit) : items };
      }
      if (command instanceof TransactWriteCommand) {
        // 장애 주입: 겹친 트랜잭션 충돌. 아무것도 쓰지 않고 TransactionConflict 사유로 취소한다.
        if (client.txThrottleNext > 0) {
          client.txThrottleNext -= 1;
          const err = new Error("Transaction cancelled: throttled");
          err.name = "TransactionCanceledException";
          err.CancellationReasons = input.TransactItems.map(() => ({ Code: "ThrottlingError" }));
          throw err;
        }
        // 장애 주입: 항목별 사유 주입. 함수(items => ["Code", ...])를 넣으면 한 번만 적용하고 아무것도 쓰지 않는다.
        if (typeof client.txReasonsNext === "function") {
          const pick = client.txReasonsNext;
          client.txReasonsNext = null;
          const codes = pick(input.TransactItems);
          const err = new Error("Transaction cancelled: injected");
          err.name = "TransactionCanceledException";
          err.CancellationReasons = input.TransactItems.map((_, i) => ({ Code: codes[i] ?? "None" }));
          throw err;
        }
        if (client.txConflictNext > 0) {
          client.txConflictNext -= 1;
          const err = new Error("Transaction cancelled: conflict");
          err.name = "TransactionCanceledException";
          err.CancellationReasons = input.TransactItems.map(() => ({ Code: "TransactionConflict" }));
          throw err;
        }
        // 1) 모든 조건을 쓰기 전 상태로 검사한다. 하나라도 실패하면 아무것도 쓰지 않는다.
        const reasons = input.TransactItems.map((op) => {
          const spec = op.Put ?? op.Update ?? op.Delete ?? op.ConditionCheck;
          if (!spec) throw new Error("fake-dynamo: 지원하지 않는 트랜잭션 항목");
          const t = table(spec.TableName);
          const key = op.Put ? keyOf(keyFromItem(op.Put.Item)) : keyOf(spec.Key);
          const existing = t.get(key)?.item;
          const ok = evalCondition(spec.ConditionExpression, existing, spec.ExpressionAttributeNames ?? {}, spec.ExpressionAttributeValues ?? {});
          return ok ? { Code: "None" } : { Code: "ConditionalCheckFailed" };
        });
        if (reasons.some((r) => r.Code !== "None")) {
          const err = new Error("Transaction cancelled");
          err.name = "TransactionCanceledException";
          err.CancellationReasons = reasons;
          throw err;
        }
        // 2) 모두 통과하면 순서대로 적용한다.
        for (const op of input.TransactItems) {
          if (op.ConditionCheck) continue;
          if (op.Put) {
            stamp(table(op.Put.TableName), keyOf(keyFromItem(op.Put.Item)), op.Put.Item);
          } else if (op.Update) {
            const t = table(op.Update.TableName);
            const k = keyOf(op.Update.Key);
            stamp(t, k, applyUpdate(t, op.Update, t.get(k)?.item));
          } else if (op.Delete) {
            table(op.Delete.TableName).delete(keyOf(op.Delete.Key));
          }
        }
        return {};
      }
      throw new Error("fake-dynamo: 알 수 없는 명령");
    },
  };
  return {
    client,
    /** 테이블 전체 항목(복사본). 원문 덤프 검사용. */
    dump() {
      const out = [];
      for (const [name, t] of tables) for (const [k, rec] of t) out.push({ table: name, key: k, item: clone(rec.item) });
      return out;
    },
    /** 테스트가 직접 항목을 넣는다(대조 케이스·계정 상태 설정). */
    rawPut(tableName, item, keyNames) {
      const Key = keyNames ? Object.fromEntries(keyNames.map((n) => [n, item[n]])) : keyFromItem(item);
      table(tableName).set(keyOf(Key), { item: clone(item), writtenAt: 0 });
    },
    rawDelete(tableName, Key) { table(tableName).delete(keyOf(Key)); },
    rawGet(tableName, Key) { return clone(table(tableName).get(keyOf(Key))?.item); },
    tableNames() { return [...tables.keys()]; },
  };
}
