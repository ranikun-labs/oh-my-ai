import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import {
  initialRun, initialize, runCommand, sqliteStore,
} from './lib/tech-hive-publish-ledger.mjs';
import { createDynamoLedgerStore } from './lib/tech-hive-publish-ledger-dynamo.mjs';

const hash = value => createHash('sha256').update(value).digest('hex');
const identity = hash(JSON.stringify(['site/SPACE', 'TH-test']));
const itemKey = sub => 'USER#' + sub + '|PUB#' + identity;
const targets = { catalog: 'catalog-9', issue: 'RPL-197' };
const scope = { space: 'site/SPACE', source: 'https://example.org/topic' };
const tick = () => new Promise(resolve => setImmediate(resolve));
const sequentialIds = (prefix = 'ticket') => {
  let n = 0;
  return () => `${prefix}-${++n}`;
};

// 가짜 DynamoDB 클라이언트. get은 스냅샷을 찍은 뒤 비동기로 양보하므로, 두 호출이 같은 버전을 읽고 경합할 수 있다.
// put의 조건은 실제 ConditionExpression과 같은 방식으로 평가한다. 조건 실패는 false를 돌려준다.
function fakeDynamo({ items = {}, beforePut = null } = {}) {
  const table = structuredClone(items);
  const client = {
    table,
    puts: 0,
    async get(key) {
      const snapshot = structuredClone(table[key.PK + '|' + key.SK] ?? null);
      await tick();
      return snapshot;
    },
    async put(item, condition) {
      client.puts += 1;
      const id = item.PK + '|' + item.SK;
      if (beforePut) beforePut(table, id);
      const cur = table[id];
      const ok = condition.notExists === true
        ? cur === undefined
        : cur !== undefined && cur.version === condition.version && cur.owner === condition.owner;
      if (!ok) return false;
      table[id] = structuredClone(item);
      return true;
    },
  };
  return client;
}

const storedItem = (sub, state, version = 1, owner = 'remote') =>
  ({ PK: 'USER#' + sub, SK: 'PUB#' + identity, owner, version, state });

test('(b) SQLite와 DynamoDB 저장소가 같은 흐름에서 같은 result와 최종 state를 낸다', async t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'th-store-eq-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'ledger.sqlite');
  initialize(file, identity, initialRun(targets.catalog, targets.issue));
  const sqlite = sqliteStore(file);
  const client = fakeDynamo();
  const dynamo = createDynamoLedgerStore({ client, sub: 'user-1' });

  // 같은 명령 순서를 두 저장소에 각각 돌린다. 발급 ticket은 두 번 모두 같은 순번으로 만든다.
  async function drive(store) {
    const randomUUID = sequentialIds();
    const out = [];
    const call = async (command, args = {}) => {
      const r = await runCommand(store, identity, command, { ...scope, ...args }, { randomUUID });
      out.push(r);
      return r;
    };
    const keyOf = async name => (await call('plan')).steps[name].key;
    const look = (key, ids) => JSON.stringify({ key, ids, complete: true, basis: 'server-unique' });

    await call('begin', { ...targets });
    let key = await keyOf('detail');
    await call('prepare', { step: 'detail', lookup: look(key, []) });
    await call('observe', { step: 'detail', lookup: look(key, ['101']) });
    key = await keyOf('catalog');
    const c1 = await call('prepare', { step: 'catalog', lookup: look(key, []) });
    await call('rejected', { step: 'catalog', ticket: c1.ticket });
    await call('prepare', { step: 'catalog', lookup: look(key, []) });
    await call('observe', { step: 'catalog', lookup: look(key, ['201']) });
    key = await keyOf('jira_link');
    await call('prepare', { step: 'jira_link', lookup: look(key, []) });
    await call('observe', { step: 'jira_link', lookup: look(key, ['301']) });
    const lookups = {};
    for (const [name, ids] of [['detail', ['101']], ['catalog', ['201']], ['jira_link', ['301']]]) {
      lookups[name] = { key: await keyOf(name), ids, complete: true, basis: 'server-unique' };
    }
    await call('report', { lookup: JSON.stringify(lookups) });
    return out;
  }

  const fromSqlite = await drive(sqlite);
  const fromDynamo = await drive(dynamo);
  assert.deepEqual(fromDynamo, fromSqlite);
  assert.equal(fromSqlite.at(-1).exit, 0);
  assert.equal(fromSqlite.at(-1).status, 'DONE');

  const sqliteState = new DatabaseSync(file).prepare('SELECT state FROM publication WHERE id = ?').get(identity).state;
  assert.equal(client.table[itemKey('user-1')].state, sqliteState);
});

test('(c) 조건 실패는 최신 state 위에서 다시 실행되고, 그 결과가 저장된다', async () => {
  const foreign = JSON.stringify({ ...initialRun(targets.catalog, targets.issue), foreign: true });
  let interleaved = false;
  const client = fakeDynamo({
    beforePut(table, id) {
      // 첫 put 직전에 다른 쓰기가 끼어든다.
      if (interleaved) return;
      interleaved = true;
      table[id] = storedItem('user-1', foreign, 1);
    },
  });
  const store = createDynamoLedgerStore({ client, sub: 'user-1' });
  const seen = [];
  const result = await store.update(identity, current => {
    seen.push(current);
    return { state: JSON.stringify({ attempt: seen.length }), result: { attempt: seen.length } };
  });
  assert.deepEqual(seen, [null, foreign]); // 재시도는 오래된 스냅샷이 아니라 끼어든 최신 state를 읽는다
  assert.deepEqual(result, { attempt: 2 });
  assert.equal(client.table[itemKey('user-1')].state, JSON.stringify({ attempt: 2 }));
  assert.equal(client.table[itemKey('user-1')].version, 2);
});

test('(c) 연속 3회 조건 실패면 오류를 던지고 result를 돌려주지 않는다', async () => {
  const client = fakeDynamo({
    items: { [itemKey('user-1')]: storedItem('user-1', '{"v":0}', 1) },
    beforePut(table, id) { table[id].version += 1; }, // 매번 다른 쓰기가 먼저 도착한다
  });
  const store = createDynamoLedgerStore({ client, sub: 'user-1' });
  let calls = 0;
  await assert.rejects(
    store.update(identity, () => { calls += 1; return { state: '{"n":' + calls + '}', result: { ok: calls } }; }),
    /nothing was saved/,
  );
  assert.equal(calls, 3);
  assert.equal(client.puts, 3);
  assert.equal(client.table[itemKey('user-1')].state, '{"v":0}');
});

test('(c) 저장 호출이 오류로 실패하면 result를 돌려주지 않는다 (거짓 성공 금지)', async () => {
  const client = fakeDynamo({ items: { [itemKey('user-1')]: storedItem('user-1', '{}', 1) } });
  client.put = async () => { throw Error('ProvisionedThroughputExceeded'); };
  const store = createDynamoLedgerStore({ client, sub: 'user-1' });
  await assert.rejects(
    store.update(identity, () => ({ state: '{"x":1}', result: { fake: true } })),
    /ProvisionedThroughputExceeded/,
  );
});

test('(c) 재시도 때 발급되는 ticket은 새 값이고, 커밋된 ticket만 state에 남는다', async () => {
  const tickets = [];
  let interleaved = false;
  const client = fakeDynamo({
    items: { [itemKey('user-1')]: storedItem('user-1', JSON.stringify(initialRun(targets.catalog, targets.issue)), 1) },
    beforePut(table, id) {
      if (interleaved) return;
      interleaved = true;
      table[id].version += 1; // 첫 시도를 버전 충돌로 실패시킨다
    },
  });
  const store = createDynamoLedgerStore({ client, sub: 'user-1' });
  const ids = sequentialIds('ticket');
  const randomUUID = () => { const id = ids(); tickets.push(id); return id; };
  const plan = await runCommand(store, identity, 'plan', scope, { randomUUID });
  const result = await runCommand(store, identity, 'prepare', {
    ...scope, step: 'detail',
    lookup: JSON.stringify({ key: plan.steps.detail.key, ids: [], complete: true, basis: 'server-unique' }),
  }, { randomUUID });
  assert.equal(tickets.length, 2); // prepare 2회(첫 시도 충돌 후 재시도). plan은 ticket을 만들지 않는다
  assert.equal(result.action, 'write');
  assert.equal(result.ticket, tickets.at(-1));
  assert.notEqual(result.ticket, tickets.at(-2));
  assert.ok(client.table[itemKey('user-1')].state.includes(result.ticket));
  assert.ok(!client.table[itemKey('user-1')].state.includes(tickets.at(-2)));
});

test('(d) 같은 identity에 prepare를 동시에 2번 보내도 write와 ticket은 하나만 나온다', async () => {
  const client = fakeDynamo();
  const store = createDynamoLedgerStore({ client, sub: 'user-1' });
  await runCommand(store, identity, 'begin', { ...targets, ...scope }, { randomUUID: sequentialIds() });
  const plan = await runCommand(store, identity, 'plan', scope, { randomUUID: sequentialIds() });
  const args = {
    ...scope, step: 'detail',
    lookup: JSON.stringify({ key: plan.steps.detail.key, ids: [], complete: true, basis: 'server-unique' }),
  };
  const [a, b] = await Promise.all([
    runCommand(store, identity, 'prepare', args, { randomUUID: sequentialIds('a') }),
    runCommand(store, identity, 'prepare', args, { randomUUID: sequentialIds('b') }),
  ]);
  const results = [a, b];
  assert.equal(results.filter(r => r.action === 'write').length, 1, JSON.stringify(results));
  assert.equal(results.filter(r => r.ticket !== undefined).length, 1);
  assert.equal(results.filter(r => r.action === 'stop').length, 1);
  assert.equal(client.table[itemKey('user-1')].version, 2); // begin 1회 + 승자의 prepare 1회. 패자는 stop으로 쓰지 않는다
});

test('(e) owner가 remote가 아닌 item은 읽기와 쓰기를 모두 거부한다', async () => {
  const client = fakeDynamo({ items: { [itemKey('user-1')]: storedItem('user-1', '{}', 3, 'local') } });
  const store = createDynamoLedgerStore({ client, sub: 'user-1' });
  await assert.rejects(store.update(identity, () => ({ state: '{}', result: {} })), /owner|remote/i);
  assert.equal(client.puts, 0);
});

test('(e) sub가 비어 있거나 공백이 섞이면 저장소 생성을 거부한다', () => {
  for (const sub of ['', '   ', ' user-1', undefined, null]) {
    assert.throws(() => createDynamoLedgerStore({ client: fakeDynamo(), sub }), /sub/);
  }
});
