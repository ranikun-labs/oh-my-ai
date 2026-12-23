// 테스트용 가짜 DynamoDB 클라이언트 (RPL-448). 메모리 Map 기반이며 AWS를 호출하지 않는다. 범용 에뮬레이터가 아니다.
//
// 지원 범위(이 밖은 모두 명시적으로 던진다):
//   - 명령: Get, Put, Update, Delete, Query(GSI 등치·revoke-retry 색인), TransactWrite.
//   - 키 스키마: DEFAULT_TABLE_SCHEMAS 표에 이름별로 명시한다(토큰·oauth-state는 pk, 계정 상태는 accountId, 핸드오프는 nonceHash).
//     표에 없는 테이블은 ResourceNotFoundException으로 실패한다. schemas 옵션으로 표를 덮어쓸 수 있다.
//     Get·Update·Delete의 Key는 스키마 속성과 정확히 같아야 한다(누락·추가 속성 거부). Put의 Item은 스키마 속성을 모두 가져야 한다.
//     위반은 DynamoDB의 ValidationException과 같은 이름의 오류로 던진다.
//   - 조건식: 괄호, AND, OR를 DynamoDB 우선순위(AND가 OR보다 먼저, 괄호가 가장 먼저)로 평가한다.
//     원자 조건은 attribute_exists(#x), attribute_not_exists(#x), #x = :v, #x < :v, #x > :v, #x <= :v, #x >= :v, 그리고 속성끼리 비교 #x = #y, #x < #y, #x > #y 만 지원한다.
//     UpdateItem 조건 실패 시 ReturnValuesOnConditionCheckFailure=ALL_OLD면 기존 항목을 err.Item으로 준다.
//     그 밖의 연산자(<=, >=, <>, IN, BETWEEN 등)와 함수(begins_with, contains, size 등)는 UnsupportedConditionError로 던진다.
//   - 갱신식: SET 항목은 `#x = :v`, `#x = if_not_exists(#x, :v)`, `#x = if_not_exists(#x, :z) + :one` 만 지원한다. REMOVE는 `REMOVE #x`와 중첩 경로 `REMOVE #p.#s`(상위 맵이 있을 때)를 지원한다.
//   - ReturnValues: ALL_NEW면 갱신 뒤 항목을 Attributes로 돌려준다.
// 장애 주입: client.hook(name, input)(매 명령 전), txConflictNext, txThrottleNext, txReasonsNext, gsiLagMs.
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

export class UnsupportedConditionError extends Error {
  constructor(message) {
    super(`fake-dynamo: 지원하지 않는 식 ${message}`);
    this.name = "UnsupportedConditionError";
  }
}

const validation = (message) => {
  const err = new Error(`fake-dynamo: ${message}`);
  err.name = "ValidationException";
  return err;
};

const conditionalFail = (message = "The conditional request failed") => {
  const err = new Error(message);
  err.name = "ConditionalCheckFailedException";
  return err;
};

// ---------- 조건식 토큰화·파싱·평가 ----------
function tokenize(expr) {
  const tokens = [];
  const re = /\s*(\(|\)|,|<=|>=|=|<|>|#\w+|:\w+|[A-Za-z_]\w*)/y;
  let pos = 0;
  while (pos < expr.length) {
    if (/^\s*$/.test(expr.slice(pos))) break;
    re.lastIndex = pos;
    const m = re.exec(expr);
    if (!m) throw new UnsupportedConditionError(expr.slice(pos).trim() || expr);
    tokens.push(m[1]);
    pos = re.lastIndex;
  }
  return tokens;
}

// 문법: or := and (OR and)* ; and := unary (AND unary)* ; unary := '(' or ')' | atom
// atom := fn '(' #name ')' | #name ('=' | '<' | '>') ':value'
function parseCondition(expr) {
  const tokens = tokenize(expr);
  let i = 0;
  const peek = () => tokens[i];
  const take = (expected) => {
    const t = tokens[i];
    if (expected !== undefined && t !== expected) throw new UnsupportedConditionError(`${expr} (기대 ${expected}, 받음 ${t ?? "끝"})`);
    i += 1;
    return t;
  };
  const parseOr = () => {
    let left = parseAnd();
    while (peek() === "OR") { take("OR"); left = { op: "or", left, right: parseAnd() }; }
    return left;
  };
  const parseAnd = () => {
    let left = parseUnary();
    while (peek() === "AND") { take("AND"); left = { op: "and", left, right: parseUnary() }; }
    return left;
  };
  const parseUnary = () => {
    if (peek() === "(") {
      take("(");
      const inner = parseOr();
      take(")");
      return inner;
    }
    return parseAtom();
  };
  const parseAtom = () => {
    const t = take();
    if (t === undefined) throw new UnsupportedConditionError(`${expr} (끝에서 피연산자 필요)`);
    if (t === "attribute_exists" || t === "attribute_not_exists") {
      take("(");
      const name = take();
      if (!/^#\w+$/.test(name ?? "")) throw new UnsupportedConditionError(`${expr} (속성 자리표시자 필요)`);
      take(")");
      return { op: t, name };
    }
    if (/^[A-Za-z_]\w*$/.test(t)) throw new UnsupportedConditionError(`${expr} (함수·예약 이름 ${t})`);
    if (!/^#\w+$/.test(t)) throw new UnsupportedConditionError(`${expr} (속성 자리표시자 필요)`);
    const cmp = take();
    if (cmp !== "=" && cmp !== "<" && cmp !== ">" && cmp !== "<=" && cmp !== ">=") throw new UnsupportedConditionError(`${expr} (연산자 ${cmp})`);
    const value = take();
    if (/^#\w+$/.test(value ?? "")) return { op: "cmp", name: t, cmp, value, valueIsAttr: true };
    if (!/^:\w+$/.test(value ?? "")) throw new UnsupportedConditionError(`${expr} (값 자리표시자 필요)`);
    return { op: "cmp", name: t, cmp, value };
  };
  const tree = parseOr();
  if (i !== tokens.length) throw new UnsupportedConditionError(`${expr} (남은 토큰 ${tokens.slice(i).join(" ")})`);
  return tree;
}

function evalTree(node, item, names, values) {
  const attrOf = (placeholder) => {
    if (!(placeholder in names)) throw validation(`정의되지 않은 이름 자리표시자 ${placeholder}`);
    return names[placeholder];
  };
  const valueOf = (placeholder) => {
    if (!(placeholder in values)) throw validation(`정의되지 않은 값 자리표시자 ${placeholder}`);
    return values[placeholder];
  };
  switch (node.op) {
    case "and": return evalTree(node.left, item, names, values) && evalTree(node.right, item, names, values);
    case "or": return evalTree(node.left, item, names, values) || evalTree(node.right, item, names, values);
    case "attribute_exists": return item !== undefined && item[attrOf(node.name)] !== undefined;
    case "attribute_not_exists": return !(item !== undefined && item[attrOf(node.name)] !== undefined);
    case "cmp": {
      const attr = item === undefined ? undefined : item[attrOf(node.name)];
      const v = node.valueIsAttr ? (item === undefined ? undefined : item[attrOf(node.value)]) : valueOf(node.value);
      if (node.cmp === "=") return attr !== undefined && attr === v;
      if (typeof attr !== "number" || typeof v !== "number") return false; // 속성이 없거나 숫자가 아니면 거짓
      if (node.cmp === "<") return attr < v;
      if (node.cmp === ">") return attr > v;
      if (node.cmp === "<=") return attr <= v;
      return attr >= v;
    }
    default: throw new UnsupportedConditionError(node.op);
  }
}

// 조건식 평가. 빈 식은 참이다(조건 없음). 파싱 실패와 미지원 식은 던진다.
function evalCondition(expr, item, names = {}, values = {}) {
  if (!expr) return true;
  return evalTree(parseCondition(expr), item, names, values);
}

// ---------- 갱신식 ----------
function splitTopLevel(text) {
  const parts = [];
  let depth = 0;
  let cur = "";
  for (const ch of text) {
    if (ch === "(") depth += 1;
    if (ch === ")") depth -= 1;
    if (ch === "," && depth === 0) { parts.push(cur.trim()); cur = ""; continue; }
    cur += ch;
  }
  if (cur.trim() !== "") parts.push(cur.trim());
  return parts;
}

function applySet(next, names, values, assignment) {
  const plain = assignment.match(/^(#\w+) = (:\w+)$/);
  if (plain) {
    next[names[plain[1]]] = values[plain[2]];
    return;
  }
  const ine = assignment.match(/^(#\w+) = if_not_exists\((#\w+), (:\w+)\)$/);
  if (ine && ine[1] === ine[2]) {
    const attr = names[ine[1]];
    if (next[attr] === undefined) next[attr] = values[ine[3]];
    return;
  }
  const inc = assignment.match(/^(#\w+) = if_not_exists\((#\w+), (:\w+)\) \+ (:\w+)$/);
  if (inc && inc[1] === inc[2]) {
    const attr = names[inc[1]];
    const base = next[attr] === undefined ? values[inc[3]] : next[attr];
    next[attr] = base + values[inc[4]];
    return;
  }
  throw new UnsupportedConditionError(`갱신식 ${assignment}`);
}

function applyUpdateExpression(input, existing) {
  const names = input.ExpressionAttributeNames ?? {};
  const values = input.ExpressionAttributeValues ?? {};
  const expr = String(input.UpdateExpression ?? "");
  // SET, ADD(집합 값만), REMOVE 조합을 지원한다. 그 밖의 갱신식은 UnsupportedConditionError다.
  const m = expr.match(/^(?:SET (.*?))?(?: ?ADD (.*?))?(?: ?REMOVE ((?:#\w+(?:\.#\w+)*)(?:, ?#\w+(?:\.#\w+)*)*))?$/);
  if (!m || (m[1] === undefined && m[2] === undefined && m[3] === undefined)) throw new UnsupportedConditionError(`갱신식 ${expr}`);
  const next = { ...(existing ? structuredClone(existing) : { ...input.Key }) };
  if (m[1] !== undefined) {
    for (const a of splitTopLevel(m[1])) applySet(next, names, values, a);
  }
  if (m[2] !== undefined) {
    for (const a of splitTopLevel(m[2])) {
      const [n, v] = a.trim().split(/\s+/);
      if (!(n in names) || !/^#\w+$/.test(n ?? "")) throw validation(`정의되지 않은 이름 자리표시자 ${n}`);
      if (!/^:\w+$/.test(v ?? "") || !(v in values)) throw validation(`정의되지 않은 값 자리표시자 ${v}`);
      const add = values[v];
      if (!(add instanceof Set)) throw new UnsupportedConditionError(`ADD 값은 집합이어야 한다 ${v}`);
      const attr = names[n];
      const cur = next[attr] instanceof Set ? next[attr] : new Set();
      next[attr] = new Set([...cur, ...add]);
    }
  }
  if (m[3] !== undefined) {
    for (const ph of m[3].split(",").map((x) => x.trim())) {
      // 중첩 경로(#p.#s)는 상위 맵이 있어야 한다. 실제 DynamoDB처럼 상위가 없으면 검증 오류다.
      const parts = ph.split(".");
      for (const part of parts) if (!(part in names)) throw validation(`정의되지 않은 이름 자리표시자 ${part}`);
      let parent = next;
      for (const part of parts.slice(0, -1)) {
        const child = parent[names[part]];
        if (child === null || typeof child !== "object" || Array.isArray(child)) throw validation("문서 경로가 없다");
        parent = child;
      }
      delete parent[names[parts[parts.length - 1]]];
    }
  }
  return next;
}

// 기본 테이블 키 스키마 표(RPL-448). 이 저장소 테스트와 코드가 쓰는 테이블 이름을 명시한다.
// - 토큰·grant·oauth-state 테이블: pk
// - 계정 상태 테이블(§17.2.a): accountId
// - 핸드오프 테이블(§17.2.b): nonceHash
// 표에 없는 테이블은 실패한다(ResourceNotFoundException). 첫 Put에서 키를 추정하지 않는다.
export const DEFAULT_TABLE_SCHEMAS = Object.freeze({
  "harden-test-table": Object.freeze(["pk"]),
  "live-token-table": Object.freeze(["pk"]),
  "oauth-test-table": Object.freeze(["pk"]),
  "oauth-entry-test-table": Object.freeze(["pk"]),
  "revoke-retry-test-table": Object.freeze(["pk"]),
  "m20-scheduled-test-table": Object.freeze(["pk"]),
  "test-oauth-state": Object.freeze(["pk"]),
  "unused-token-table": Object.freeze(["pk"]),
  "harden-status-table": Object.freeze(["accountId"]),
  "live-status-table": Object.freeze(["accountId"]),
  "oauth-entry-status-table": Object.freeze(["accountId"]),
  "account-status-test-table": Object.freeze(["accountId"]),
  "test-account-status": Object.freeze(["accountId"]),
  "detail-account-status": Object.freeze(["accountId"]),
  "test-platform-identity-handoff": Object.freeze(["nonceHash"]),
});

// 식 자리표시자 엄격화(RPL-447). 실제 DynamoDB는 다음을 ValidationException으로 거부한다.
//   - 식에서 쓰지 않는 ExpressionAttributeNames·ExpressionAttributeValues 항목(미사용 :lower 류)
//   - 정의되지 않은 #이름·:값 참조
//   - 빈 맵 ExpressionAttributeNames·ExpressionAttributeValues
// 검사 대상 식: UpdateExpression, ConditionExpression, KeyConditionExpression, FilterExpression, ProjectionExpression.
// 식 문법은 보지 않는다(문법은 evalCondition·applyUpdateExpression이 맡는다).
const NAME_REF = /#[A-Za-z0-9_]+/g;
const VALUE_REF = /:[A-Za-z0-9_]+/g;
export function assertExpressionRefs({ expressions = [], names, values } = {}) {
  if (names !== undefined && Object.keys(names).length === 0) throw validation("ExpressionAttributeNames must not be empty");
  if (values !== undefined && Object.keys(values).length === 0) throw validation("ExpressionAttributeValues must not be empty");
  const usedNames = new Set();
  const usedValues = new Set();
  for (const expr of expressions) {
    if (typeof expr !== "string") continue;
    for (const m of expr.matchAll(NAME_REF)) usedNames.add(m[0]);
    for (const m of expr.matchAll(VALUE_REF)) usedValues.add(m[0]);
  }
  const definedNames = names ?? {};
  const definedValues = values ?? {};
  for (const n of usedNames) if (!(n in definedNames)) throw validation(`정의되지 않은 이름 자리표시자 ${n}`);
  for (const v of usedValues) if (!(v in definedValues)) throw validation(`정의되지 않은 값 자리표시자 ${v}`);
  for (const n of Object.keys(definedNames)) if (!usedNames.has(n)) throw validation(`식에서 쓰지 않는 이름 자리표시자 ${n}`);
  for (const v of Object.keys(definedValues)) if (!usedValues.has(v)) throw validation(`식에서 쓰지 않는 값 자리표시자 ${v}`);
}

// allOldShape: ALL_OLD 예외 Item의 형태. "plain"(기본)은 일반 JS 값이다.
// "attribute-value"는 실제 SDK 저수준 형태({N:"1500"}, {S:"..."})다. "unrecognized"는 ttl을 알 수 없는 형태({BOOL:true})로 준다.
// strictExpressions(기본 true): 식 자리표시자 엄격화. false는 특정 시험 파일에서만 임시로 끄는 용도이며 티켓 키를 주석에 남긴다.
export function createFakeDynamo({ gsiLagMs = 0, schemas = {}, allOldShape = "plain", strictExpressions = true } = {}) {
  const toWire = (item) => {
    const out = {};
    for (const [k, v] of Object.entries(item)) {
      if (allOldShape === "unrecognized" && k === "ttl") out[k] = { BOOL: true };
      else if (typeof v === "number") out[k] = { N: String(v) };
      else if (typeof v === "string") out[k] = { S: v };
      else out[k] = { M: {} };
    }
    return out;
  };
  // schemas 옵션은 기본 표를 덮어쓴다(같은 이름이면 옵션이 이긴다).
  const keySchemas = { ...DEFAULT_TABLE_SCHEMAS, ...schemas };
  // 명령 하나의 식 자리표시자를 검사한다(strictExpressions가 켜진 경우만). 식이 없으면 아무 일도 하지 않는다.
  const strictCheck = (spec) => {
    if (!strictExpressions) return;
    assertExpressionRefs({
      expressions: [spec.UpdateExpression, spec.ConditionExpression, spec.KeyConditionExpression, spec.FilterExpression, spec.ProjectionExpression],
      names: spec.ExpressionAttributeNames,
      values: spec.ExpressionAttributeValues,
    });
  };
  // key: `${TableName}|${키 JSON}` -> { item, writtenAt }
  const tables = new Map();
  const table = (name) => {
    if (!tables.has(name)) tables.set(name, new Map());
    return tables.get(name);
  };
  const clone = (v) => (v === undefined ? undefined : structuredClone(v));
  const schemaOf = (tableName) => {
    const s = keySchemas[tableName];
    if (s === undefined) {
      const err = new Error(`fake-dynamo: 키 스키마가 선언되지 않은 테이블 ${tableName}`);
      err.name = "ResourceNotFoundException";
      throw err;
    }
    return s;
  };

  // 키 스키마 검증. exact=true면 Key가 스키마 속성과 정확히 같아야 한다(Get·Update·Delete).
  const checkKey = (tableName, Key) => {
    const want = schemaOf(tableName);
    const got = Key && typeof Key === "object" ? Object.keys(Key) : [];
    const same = want.length === got.length && want.every((k) => got.includes(k));
    if (!same) throw validation(`${tableName} 키 스키마 위반: 기대 [${want.join(", ")}], 받음 [${got.join(", ")}]`);
    for (const k of want) if (Key[k] === undefined) throw validation(`${tableName} 키 값 누락: ${k}`);
    return Key;
  };
  const keyOf = (tableName, Key) => JSON.stringify(schemaOf(tableName).map((k) => [k, Key[k]]));
  const keyFromItem = (tableName, item) => {
    const Key = {};
    for (const k of schemaOf(tableName)) {
      if (item?.[k] === undefined) throw validation(`${tableName} Item에 키 속성 ${k}이 없다`);
      Key[k] = item[k];
    }
    return Key;
  };

  const stamp = (t, tableName, item) => t.set(keyOf(tableName, keyFromItem(tableName, item)), { item: clone(item), writtenAt: Date.now() });

  const client = {
    // 실제 클라이언트 설정 노출(SDK 재시도 끔). 동의 저장소 생성 검사가 읽는다.
    config: { maxAttempts: 1 },
    calls: [],
    hook: null,
    txConflictNext: 0,
    txThrottleNext: 0,
    txReasonsNext: null,
    async send(command) {
      const name = command.constructor.name;
      const input = command.input;
      client.calls.push(name);
      if (typeof client.hook === "function") await client.hook(name, input);
      if (command instanceof GetCommand) {
        if (input.ConsistentRead !== true) throw new Error("fake-dynamo: 모든 GetCommand는 ConsistentRead: true여야 한다");
        checkKey(input.TableName, input.Key);
        strictCheck(input);
        const rec = table(input.TableName).get(keyOf(input.TableName, input.Key));
        return { Item: clone(rec?.item) };
      }
      if (command instanceof PutCommand) {
        const Key = keyFromItem(input.TableName, input.Item); // 스키마 확인을 먼저 한다(없는 테이블이면 여기서 던진다)
        strictCheck(input);
        const t = table(input.TableName);
        const k = keyOf(input.TableName, Key);
        if (input.ConditionExpression && !evalCondition(input.ConditionExpression, t.get(k)?.item, input.ExpressionAttributeNames ?? {}, input.ExpressionAttributeValues ?? {})) {
          throw conditionalFail();
        }
        stamp(t, input.TableName, input.Item);
        return {};
      }
      if (command instanceof UpdateCommand) {
        checkKey(input.TableName, input.Key); // 스키마 확인을 먼저 한다
        strictCheck(input);
        const t = table(input.TableName);
        const k = keyOf(input.TableName, input.Key);
        const existing = t.get(k)?.item;
        if (!evalCondition(input.ConditionExpression, existing, input.ExpressionAttributeNames ?? {}, input.ExpressionAttributeValues ?? {})) {
          const err = conditionalFail();
          // ReturnValuesOnConditionCheckFailure=ALL_OLD: 실패 시 기존 항목을 err.Item으로 돌려준다(항목이 없으면 Item을 두지 않는다).
          if (input.ReturnValuesOnConditionCheckFailure === "ALL_OLD" && existing !== undefined && allOldShape !== "omit") {
            err.Item = allOldShape === "plain" ? clone(existing) : toWire(existing);
          }
          throw err;
        }
        const applied = applyUpdateExpression({ ...input, Key: input.Key }, existing);
        t.set(k, { item: clone(applied), writtenAt: Date.now() });
        return input.ReturnValues === "ALL_NEW" ? { Attributes: clone(applied) } : {};
      }
      if (command instanceof DeleteCommand) {
        checkKey(input.TableName, input.Key);
        strictCheck(input);
        const dt = table(input.TableName);
        const dk = keyOf(input.TableName, input.Key);
        if (!evalCondition(input.ConditionExpression, dt.get(dk)?.item, input.ExpressionAttributeNames ?? {}, input.ExpressionAttributeValues ?? {})) {
          throw conditionalFail();
        }
        dt.delete(dk);
        return {};
      }
      if (command instanceof QueryCommand) {
        if (input.ConsistentRead) throw new Error("fake-dynamo: GSI 질의는 ConsistentRead를 쓸 수 없다");
        strictCheck(input);
        if (input.IndexName === "revoke-retry-index") {
          // sparse GSI(PK retryPending, SK nextAt, KEYS_ONLY). 조건: "#rp = :p AND #nx <= :now". 페이지는 Limit·ExclusiveStartKey.
          const m2 = input.KeyConditionExpression.match(/^(#\w+) = (:\w+) AND (#\w+) <= (:\w+)$/);
          if (!m2) throw new UnsupportedConditionError(`색인 질의식 ${input.KeyConditionExpression}`);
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
        if (!m) throw new UnsupportedConditionError(`질의식 ${input.KeyConditionExpression}`);
        const attr = input.ExpressionAttributeNames[m[1]];
        const val = input.ExpressionAttributeValues[m[2]];
        const visibleAt = Date.now() - gsiLagMs;
        const items = [...table(input.TableName).values()]
          .filter((rec) => rec.writtenAt <= visibleAt && rec.item[attr] === val)
          .map((rec) => clone(rec.item));
        if (input.IndexName === "grantId-index") {
          // 실제 색인처럼 키만 돌려주고(KEYS_ONLY), Limit·ExclusiveStartKey로 이어 읽는다.
          const from = input.ExclusiveStartKey?.pk;
          const keys = items.map((it) => ({ pk: it.pk, grantId: it.grantId })).sort((x, y) => (x.pk < y.pk ? -1 : 1)).filter((k) => from === undefined || k.pk > from);
          const page = input.Limit ? keys.slice(0, input.Limit) : keys;
          return { Items: page, ...(page.length < keys.length ? { LastEvaluatedKey: { ...page.at(-1) } } : {}) };
        }
        return { Items: input.Limit ? items.slice(0, input.Limit) : items };
      }
      if (command instanceof TransactWriteCommand) {
        // 항목 검사: 조건 평가와 장애 주입보다 먼저 전체 항목을 본다. 위반이면 ValidationException이고 아무것도 쓰지 않는다.
        for (const op of input.TransactItems) strictCheck(op.Put ?? op.Update ?? op.Delete ?? op.ConditionCheck ?? {});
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
          if (!spec) throw new UnsupportedConditionError("트랜잭션 항목");
          const t = table(spec.TableName);
          const key = op.Put ? keyOf(spec.TableName, keyFromItem(spec.TableName, op.Put.Item)) : (checkKey(spec.TableName, spec.Key), keyOf(spec.TableName, spec.Key));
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
            stamp(table(op.Put.TableName), op.Put.TableName, op.Put.Item);
          } else if (op.Update) {
            const t = table(op.Update.TableName);
            const k = keyOf(op.Update.TableName, op.Update.Key);
            const applied = applyUpdateExpression(op.Update, t.get(k)?.item);
            t.set(k, { item: clone(applied), writtenAt: Date.now() });
          } else if (op.Delete) {
            table(op.Delete.TableName).delete(keyOf(op.Delete.TableName, op.Delete.Key));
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
    /** 테스트가 직접 항목을 넣는다. 키 스키마 검사를 거친다. */
    rawPut(tableName, item) {
      table(tableName).set(keyOf(tableName, keyFromItem(tableName, item)), { item: clone(item), writtenAt: 0 });
    },
    rawDelete(tableName, Key) { table(tableName).delete(keyOf(tableName, checkKey(tableName, Key))); },
    rawGet(tableName, Key) { return clone(table(tableName).get(keyOf(tableName, checkKey(tableName, Key)))?.item); },
    tableNames() { return [...tables.keys()]; },
  };
}

// 테스트 내부 검사용으로만 노출한다(조건식 평가 사례 테스트).
export const __testing = { parseCondition, evalCondition };

/** 정상 계정(ACTIVE·GRANTED) 상태 행을 넣고 계정 상태 테이블 이름을 돌려준다. Grant 발급 조건(부록 P.6)의 전제다. */
export function activeAccount(ddb, accountId) {
  ddb.rawPut("test-account-status", { accountId, accountStatus: "ACTIVE", devAiAccess: "GRANTED" });
  return "test-account-status";
}
