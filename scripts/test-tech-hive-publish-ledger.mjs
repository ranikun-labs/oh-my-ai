import assert from 'node:assert/strict';
import { fork, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('./tech-hive-publish-ledger.mjs', import.meta.url));
const scope = ['--space', 'site/SPACE', '--source', 'https://example.org/topic'];
const targets = ['--catalog', 'catalog-9', '--issue', 'RPL-197'];
function caller(dir) {
  return (command, ...args) => {
    // Child processes see the same virtual clock as the fake connector.
    const clock = "import {mock} from 'node:test';mock.timers.enable({apis:['Date'],now:" + Date.now() + "})";
    const p = spawnSync(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(clock), cli, command, ...scope, ...args], {
      encoding: 'utf8', env: { ...process.env, XDG_STATE_HOME: dir },
    });
    assert.ifError(p.error);
    assert.ok(p.stdout.trim(), p.stderr);
    return { ...JSON.parse(p.stdout), exit: p.status };
  };
}
class Connector {
  rows = { detail: [], catalog: [], jira_link: [] };
  calls = [];
  pending = [];
  constructor(unique = true, singlePublisher = true) {
    this.unique = unique;
    this.singlePublisher = singlePublisher;
  }
  create(step) {
    this.calls.push(step);
    if (this.unique && this.rows[step].length) return 'title-exists';
    this.rows[step].push(String(this.calls.length + 100));
    return 'created';
  }
  lookup(key, step) {
    const basis = this.unique ? 'server-unique' : this.singlePublisher ? 'single-publisher' : 'unknown';
    return { key, ids: [...this.rows[step]], complete: true, basis };
  }
}
function fixture(t, remote = new Connector(), targetsForRun = targets) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'th-publish-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const call = caller(dir);
  const run = call('begin', ...targetsForRun);
  assert.equal(run.exit, 0);
  function read(command, step, ...extra) {
    const { key } = call('plan').steps[step];
    return call(command, '--step', step, '--lookup', JSON.stringify(remote.lookup(key, step)), ...extra);
  }
  function publish(step) {
    const decision = read('prepare', step);
    assert.equal(decision.exit, decision.action === 'write' ? 0 : 1);
    if (decision.action === 'write') remote.create(step);
    return read('observe', step);
  }
  function report() {
    const { steps } = call('plan');
    const lookups = Object.fromEntries(Object.entries(steps).map(([step, { key }]) =>
      [step, remote.lookup(key, step)]));
    return call('report', '--lookup', JSON.stringify(lookups));
  }
  return { dir, call, remote, run, read, publish, report };
}

if (process.argv[2] === '--publisher') {
  // Independent device/process. The parent acts as a server and controls delivery order.
  const call = caller(process.argv[3]);
  const { steps, title } = call('begin');
  const lookup = { key: steps.detail.key, ids: [], complete: true };
  const permit = call('prepare', '--step', 'detail', '--lookup', JSON.stringify(lookup));
  process.send({ action: permit.action, title });
  const [observation] = await once(process, 'message');
  call('observe', '--step', 'detail', '--lookup', JSON.stringify(observation));
  process.send('observed');
  const [reply] = await once(process, 'message');
  process.send(call('report', '--lookup', JSON.stringify(reply)));
  process.disconnect();
} else {
  test('S1 normal publication requires a complete, scoped readback', t => {
    const f = fixture(t);
    for (const step of Object.keys(f.run.steps)) assert.equal(f.publish(step).steps[step].status, 'DONE');
    const result = f.report();
    assert.equal(result.exit, 0);
    assert.equal(result.status, 'DONE');
    assert.deepEqual(f.remote.calls, ['detail', 'catalog', 'jira_link']);
    for (const lookup of [null, { ids: ['101'] }, { ...f.remote.lookup('wrong', 'detail') },
      { ...f.remote.lookup(f.run.steps.detail.key, 'detail'), complete: false }]) {
      assert.equal(f.call('report', '--lookup', JSON.stringify(lookup)).exit, 6);
    }
    f.remote.rows.detail = [];
    assert.equal(f.report().exit, 6);
    const solo = fixture(t, new Connector(false), []);
    assert.equal(solo.call('report').exit, 5);
    const first = solo.read('prepare', 'detail');
    solo.call('rejected', '--step', 'detail', '--ticket', first.ticket);
    assert.equal(solo.call('report').exit, 4);
    solo.publish('detail');
    assert.equal(solo.report().exit, 0);
    assert.equal(solo.call('report').exit, 6);
  });

  test('R1 old detail-only report cannot certify removed links', t => {
    const f = fixture(t);
    for (const step of Object.keys(f.run.steps)) f.publish(step);
    const saved = f.remote.rows.catalog;
    f.remote.rows.catalog = [];
    f.remote.rows.jira_link = [];
    const detail = f.remote.lookup(f.run.steps.detail.key, 'detail');
    assert.equal(f.call('report', '--lookup', JSON.stringify(detail)).exit, 6);
    const result = f.report();
    assert.equal(result.exit, 6);
    assert.equal(result.steps.catalog.status, 'UNVERIFIED');
    assert.equal(result.steps.jira_link.status, 'UNVERIFIED');
    f.remote.rows.catalog = ['replacement'];
    f.remote.rows.jira_link = [f.call('plan').steps.jira_link.id];
    const mismatch = f.report();
    assert.equal(mismatch.exit, 6);
    assert.equal(mismatch.steps.catalog.id, saved[0]);
    assert.equal(mismatch.steps.catalog.status, 'UNVERIFIED');
  });

  test('S2 only catalog is written again on resume', t => {
    const f = fixture(t);
    f.publish('detail');
    const first = f.read('prepare', 'catalog');
    assert.equal(first.action, 'write');
    f.remote.calls.push('catalog'); // definitive rejection, no row
    f.call('rejected', '--step', 'catalog', '--ticket', first.ticket);
    f.publish('jira_link');
    assert.equal(f.report().exit, 3);
    const before = f.remote.calls.length;
    for (const step of Object.keys(f.run.steps)) f.publish(step);
    assert.deepEqual(f.remote.calls.slice(before), ['catalog']);
    assert.equal(f.report().exit, 0);
    for (const name of ['jira_link', 'catalog']) {
      const saved = f.remote.rows[name];
      f.remote.rows[name] = [];
      assert.equal(f.read('observe', name).steps[name].status, 'UNVERIFIED');
      assert.equal(f.report().exit, 6);
      f.remote.rows[name] = saved;
      f.read('observe', name);
    }
    f.remote.rows.jira_link.push('second-link');
    assert.equal(f.read('observe', 'jira_link').steps.jira_link.status, 'DUPLICATE');
    assert.equal(f.report().exit, 7);
  });

  test('S3 timeout that committed is recovered by readback', t => {
    const f = fixture(t, new Connector(), []);
    assert.equal(f.read('prepare', 'detail').action, 'write');
    f.remote.create('detail'); // receipt lost
    assert.equal(f.call('report').exit, 6);
    const resume = f.read('prepare', 'detail');
    assert.equal(resume.exit, 1);
    assert.equal(resume.steps.detail.status, 'DONE');
    assert.equal(resume.action, 'stop');
    assert.equal(f.report().steps.detail.id, '101');
    assert.equal(f.report().exit, 0);
    assert.deepEqual(f.remote.calls, ['detail']);
  });

  test('S4 approved retry races a delayed original on both kinds of server', t => {
    for (const unique of [true, false]) {
      const f = fixture(t, new Connector(unique), []);
      assert.equal(f.read('prepare', 'detail').action, 'write');
      assert.equal(f.read('prepare', 'detail').action, 'stop');
      assert.equal(f.read('prepare', 'detail', '--retry-approved').action, 'write');
      f.remote.create('detail'); // first arrives just before retry
      assert.equal(f.remote.create('detail'), unique ? 'title-exists' : 'created');
      f.read('observe', 'detail');
      const report = f.report();
      assert.equal(report.exit, unique ? 0 : 7);
      if (unique) assert.equal(report.steps.detail.id, '101');
    }
  });

  test('S5 singleton at minute 10, late first create at minute 11', t => {
    t.mock.timers.enable({ apis: ['Date'], now: 0 });
    const f = fixture(t, new Connector(false), []);
    assert.equal(f.read('prepare', 'detail').action, 'write');
    f.remote.pending.push(() => f.remote.create('detail'));
    assert.equal(f.read('prepare', 'detail', '--retry-approved').action, 'write');
    f.remote.create('detail');
    t.mock.timers.tick(600_000);
    assert.equal(f.report().exit, 6);
    t.mock.timers.tick(60_000);
    f.remote.pending.pop()();
    assert.equal(f.report().exit, 7);
    assert.equal(f.call('report').exit, 7);
  });

  test('S6 a fresh invocation cannot overwrite a pinned ID or erase a conflict', t => {
    const f = fixture(t, new Connector(), []);
    f.publish('detail');
    const original = f.report().steps.detail.id;
    f.call('begin');
    f.remote.rows.detail = ['different'];
    const conflict = f.report();
    assert.equal(conflict.steps.detail.id, original);
    assert.equal(conflict.exit, 6); // the current singleton does not match the pinned ID
    assert.equal(f.call('plan').steps.detail.status, 'DUPLICATE');
    f.remote.rows.detail = [original];
    assert.equal(f.report().exit, 7);
  });

  test('S7 two publishing processes use the same title across independent ledgers', { timeout: 20_000 }, async t => {
    for (const unique of [true, false]) {
      const remote = new Connector(unique, false);
      const devices = [fixture(t, remote, []), fixture(t, remote, [])];
      const workers = devices.map(f => fork(fileURLToPath(import.meta.url), ['--publisher', f.dir], { silent: true }));
      t.after(() => workers.forEach(w => w.kill()));
      const requests = await Promise.all(workers.map(w => once(w, 'message').then(([msg]) => msg)));
      assert.equal(requests[0].title, requests[1].title);
      assert.deepEqual(requests.map(r => r.action), ['write', 'write']);
      remote.create('detail');
      // The first device reads while the other write can still land.
      const key = devices[0].run.steps.detail.key;
      async function verify(worker) {
        const observed = once(worker, 'message');
        worker.send(remote.lookup(key, 'detail'));
        const [message] = await observed;
        assert.equal(message, 'observed');
        const reported = once(worker, 'message');
        worker.send(remote.lookup(key, 'detail'));
        return (await reported)[0];
      }
      const first = await verify(workers[0]);
      remote.create('detail');
      const results = [first, await verify(workers[1])];
      assert.deepEqual(results.map(r => r.exit), unique ? [0, 0] : [6, 7]);
      assert.equal(remote.rows.detail.length, unique ? 1 : 2);
      assert.equal(devices[0].report().exit, unique ? 0 : 7);
    }
  });

  test('S8 corrupt or truncated ledger stops begin and preserves evidence', t => {
    const f = fixture(t);
    const dir = path.join(f.dir, 'oh-my-ai', 'tech-hive', 'publish-v2');
    const file = path.join(dir, ...readdirSync(dir));
    for (const bytes of ['corrupt', '']) {
      writeFileSync(file, bytes);
      const result = f.call('begin', ...targets);
      assert.equal(result.exit, 2);
      assert.deepEqual(readFileSync(file, 'utf8'), bytes);
    }
  });

  test('R2 legacy fragmented subject blocks its normalized URL', t => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'th-publish-legacy-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const legacyDir = path.join(dir, 'oh-my-ai', 'tech-hive', 'publish-runs');
    mkdirSync(legacyDir, { recursive: true });
    const subject = 'https://example.org/topic#section';
    const file = path.join(legacyDir, createHash('sha256').update(subject).digest('hex').slice(0, 24) + '.json');
    const bytes = JSON.stringify({ schema: 1, model: 2, subject, order: ['detail'], steps: { detail: { status: 'done', epoch: 1, history: [] } } });
    writeFileSync(file, bytes);
    assert.equal(caller(dir)('begin', ...targets).exit, 2);
    assert.equal(readFileSync(file, 'utf8'), bytes);
    assert.equal(readdirSync(path.dirname(legacyDir)).includes('publish-v2'), false);
  });

  test('S9 elapsed time never changes state or authorizes another write', t => {
    t.mock.timers.enable({ apis: ['Date'], now: 0 });
    const f = fixture(t, new Connector(false), []);
    f.read('prepare', 'detail');
    const before = f.call('plan').steps;
    t.mock.timers.tick(365 * 86_400_000);
    assert.deepEqual(f.call('plan').steps, before);
    assert.equal(f.call('report').exit, 6);
    assert.equal(f.read('prepare', 'detail').action, 'stop');
    assert.deepEqual(f.remote.calls, []);
  });

  test('R3 read-only uncertainty permits a first write but never an unapproved retry', t => {
    const f = fixture(t, new Connector(false), []);
    const key = f.run.steps.detail.key;
    const incomplete = { key, ids: [], complete: false };
    assert.equal(f.call('observe', '--step', 'detail', '--lookup', JSON.stringify(incomplete)).steps.detail.status, 'UNVERIFIED');
    assert.equal(f.report().exit, 6);
    assert.equal(f.read('prepare', 'detail').action, 'write');
    assert.equal(f.read('prepare', 'detail').action, 'stop');
    f.remote.create('detail');
    assert.equal(f.read('observe', 'detail').steps.detail.status, 'DONE');

    const pending = fixture(t, new Connector(false), []);
    assert.equal(pending.read('prepare', 'detail').action, 'write');
    const retry = pending.read('prepare', 'detail', '--retry-approved');
    assert.equal(retry.action, 'write');
    pending.call('rejected', '--step', 'detail', '--ticket', retry.ticket);
    assert.equal(pending.read('prepare', 'detail').action, 'stop');
  });
}
