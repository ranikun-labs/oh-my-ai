// The connector (and its existing approval gates) remains outside the ledger.
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, linkSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const hash = value => createHash('sha256').update(value).digest('hex');
const codes = { DONE: 0, PARTIAL: 3, FAILED: 4, NOT_STARTED: 5, UNVERIFIED: 6, DUPLICATE: 7 };
const states = new Set(['READY', 'UNVERIFIED', 'FAILED', 'DUPLICATE', 'DONE']);
const validId = id => typeof id === 'string' && id.trim() === id && id.length > 0;
const newStep = () => ({ status: 'READY', id: null, ticket: null, retried: false });

function initial(catalog, issue) {
  if ([catalog, issue].some(v => v !== undefined && !validId(v))) throw Error('Invalid target');
  if (issue && !/^[A-Z][A-Z0-9_]*-[1-9]\d*$/.test(issue)) throw Error('Expected existing Jira issue key');
  const steps = { detail: newStep() };
  if (catalog) steps.catalog = newStep();
  if (issue) steps.jira_link = newStep();
  return { catalog: catalog ?? null, issue: issue ?? null, steps };
}

// Publish a fully initialized database atomically, including on simultaneous first use.
// Existing files (even empty ones) are always opened without recreating the schema.
function initialize(file, identity, state) {
  const temp = mkdtempSync(path.join(path.dirname(file), '.init-'));
  const seed = path.join(temp, 'ledger');
  try {
    const db = new DatabaseSync(seed);
    try {
      db.exec('CREATE TABLE publication (id TEXT PRIMARY KEY, state TEXT NOT NULL)');
      db.prepare('INSERT INTO publication VALUES (?, ?)').run(identity, JSON.stringify(state));
    } finally { db.close(); }
    try { linkSync(seed, file); } catch (e) { if (e.code !== 'EEXIST') throw e; }
  } finally { rmSync(temp, { recursive: true, force: true }); }
}

function validate(run) {
  const expected = initial(run.catalog ?? undefined, run.issue ?? undefined);
  if (run.catalog !== expected.catalog || run.issue !== expected.issue ||
      Object.keys(run.steps).sort().join() !== Object.keys(expected.steps).sort().join())
    throw Error('Corrupt publication targets');
  for (const { status, id, ticket, retried } of Object.values(run.steps)) {
    if (typeof retried !== 'boolean' || !states.has(status) || !(id === null || validId(id)) || (status === 'DONE' && !id) ||
        (ticket !== null && (status !== 'UNVERIFIED' || !validId(ticket))) ||
        (['READY', 'FAILED'].includes(status) && id !== null)) throw Error('Corrupt step');
  }
}

function summarize(steps, freshDetail) {
  const statuses = Object.values(steps).map(step => step.status);
  if (statuses.includes('DUPLICATE')) return 'DUPLICATE';
  if (statuses.includes('UNVERIFIED')) return 'UNVERIFIED';
  if (statuses.every(s => s === 'DONE')) return freshDetail ? 'DONE' : 'UNVERIFIED';
  if (statuses.includes('DONE')) return 'PARTIAL';
  return statuses.includes('FAILED') ? 'FAILED' : 'NOT_STARTED';
}

// observe/prepare/report all consume the same evidence format. A write receipt never verifies a step.
function inspect(step, lookup, key) {
  const scoped = lookup?.key === key && Array.isArray(lookup.ids) && lookup.ids.every(validId);
  const ids = scoped ? [...new Set(lookup.ids)] : [];
  const complete = scoped && lookup.complete === true && ids.length === lookup.ids.length;
  if (step.status === 'DUPLICATE' || ids.length > 1 || (step.id && ids.some(id => id !== step.id))) {
    step.status = 'DUPLICATE';
  } else if (complete && ids.length === 1) {
    step.id ??= ids[0];
    // A singleton while a competing write can still arrive is only a snapshot.
    const stable = lookup.basis === 'server-unique' || (lookup.basis === 'single-publisher' && !step.retried);
    step.status = stable ? 'DONE' : 'UNVERIFIED';
  } else {
    step.status = 'UNVERIFIED';
  }
  return complete && ids.length === 0;
}

export function execute(command, a) {
  if (!validId(a.space)) throw Error('Expected site-qualified space');
  const url = new URL(a.source);
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) throw Error('Expected canonical public HTTP(S) source');
  url.hash = '';
  const title = `TH-${hash(url.href)}`;
  const identity = hash(JSON.stringify([a.space, title]));
  const root = path.join(process.env.XDG_STATE_HOME || path.join(os.homedir(), '.local/state'), 'oh-my-ai/tech-hive');
  for (const source of new Set([a.source, url.href])) {
    if (existsSync(path.join(root, 'publish-runs', hash(source).slice(0, 24) + '.json')))
      throw Error('Legacy publication exists. Reconcile its evidence before starting v2.');
  }
  const dir = path.join(root, 'publish-v2');
  const file = path.join(dir, identity + '.sqlite');
  if (!existsSync(file)) {
    if (command !== 'begin') throw Error('No ledger. Begin with the approved targets first.');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    initialize(file, identity, initial(a.catalog, a.issue));
  }
  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA busy_timeout = 5000; BEGIN IMMEDIATE');
    const row = db.prepare('SELECT state FROM publication WHERE id = ?').get(identity);
    if (!row) throw Error('Missing or mismatched publication identity');
    const run = JSON.parse(row.state);
    validate(run);
    function keyFor(name) {
      const scope = [identity, name];
      if (name !== 'detail') scope.push(run.steps.detail.id, name === 'catalog' ? run.catalog : run.issue);
      return hash(JSON.stringify(scope));
    }
    const name = command === 'report' ? 'detail' : a.step;
    const step = Object.hasOwn(run.steps, name) ? run.steps[name] : null;
    let action = 'stop', ticket, freshDetail = false;
    if (command === 'begin') {
      if ((a.catalog ?? null) !== run.catalog || (a.issue ?? null) !== run.issue)
        throw Error('Existing ledger has different targets');
    } else if (command === 'rejected') {
      if (!a.ticket || a.ticket !== step?.ticket) throw Error('Receipt does not match the current write');
      // A rejected retry says nothing about the original request.
      if (step.status === 'UNVERIFIED' && !step.id && !step.retried) step.status = 'FAILED';
      step.ticket = null;
    } else if (command === 'observe' || command === 'prepare' || (command === 'report' && a.lookup !== undefined)) {
      if (!step || (command === 'report' && a.step && a.step !== 'detail')) throw Error('Unknown step for this operation');
      if (name !== 'detail' && run.steps.detail.status !== 'DONE') throw Error('Verify detail before its links');
      const prior = step.status;
      let lookup;
      try { lookup = JSON.parse(a.lookup); } catch { /* unreadable evidence is UNVERIFIED */ }
      const absent = inspect(step, lookup, keyFor(name));
      if (step.status !== 'UNVERIFIED' || step.id) step.ticket = null;
      const eligible = prior === 'READY' || prior === 'FAILED' || (prior === 'UNVERIFIED' && a['retry-approved']);
      if (command === 'prepare' && absent && eligible && !step.id) {
        step.retried ||= prior === 'UNVERIFIED';
        ticket = randomUUID();
        step.ticket = ticket;
        action = 'write';
      }
      freshDetail = command === 'report' && step.status === 'DONE';
    } else if (command !== 'report' && command !== 'plan') {
      throw Error('Unknown command');
    }
    validate(run);
    const state = JSON.stringify(run);
    if (state !== row.state) db.prepare('UPDATE publication SET state = ? WHERE id = ?').run(state, identity);
    db.exec('COMMIT');
    const steps = Object.fromEntries(Object.entries(run.steps).map(([n, s]) =>
      [n, { key: keyFor(n), status: s.status, id: s.id }]));
    const status = summarize(steps, freshDetail);
    return { title, catalog: run.catalog, issue: run.issue, steps, action, ticket, status, exit: command === 'report' ? codes[status] :
      command === 'prepare' && action !== 'write' ? 1 : 0 };
  } finally { db.close(); }
}
