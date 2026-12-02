import assert from 'node:assert/strict';
import { extractEffectiveSettings, evaluateExecOutcome } from './lib/cross-runtime-codex-observe.mjs';
const context = (id, model = 'model') => JSON.stringify({ type: 'turn_context', payload: { turn_id: id, model, effort: 'low', sandbox: 'read-only', cwd: '/repo' } });
const meta = JSON.stringify({ type: 'session_meta', payload: { session_id: 'thread', model_provider: 'openai' } });
const done = id => JSON.stringify({ type: 'event_msg', payload: { type: 'task_complete', turn_id: id } });
const parse = rows => extractEffectiveSettings(rows.join('\n'));
const requested = { mode: 'RESUME', model: 'model', effort: 'low', sandbox: 'read-only', cwd: '/repo' };
const events = { terminal: 'completed', threadId: 'thread', usage: { input_tokens: 10, cached_input_tokens: 0, output_tokens: 1 } };
const judge = (effective, baseline = { turnIds: ['old'] }) => evaluateExecOutcome({ requested, exitCode: 0, events, effective, baseline });
const current = parse([meta, context('old'), context('new', 'earlier'), context('new'), done('new')]);
assert.deepEqual(current.turnIds, ['old', 'new']);
assert.equal(current.turnContextCount, 2);
assert.equal(current.model, 'model');
assert.equal(judge(current).status, 'SUCCEEDED');
const newTurn = parse([meta, context('new', 'earlier'), context('new'), done('new')]);
assert.equal(newTurn.turnContextCount, 1);
assert.equal(newTurn.model, 'model');
assert.equal(judge(parse([meta, context('other'), context('new'), done('new')])).code, 'TURN_COUNT_UNEXPECTED');
assert.equal(judge(parse([meta, context('old'), context('new'), context('third'), done('third')])).code, 'TURN_COUNT_UNEXPECTED');
assert.equal(judge(parse([meta, context('old'), context('old'), done('old')])).code, 'STALE_TURN');
assert.equal(judge(parse([meta, context('old'), context(undefined), context('new'), done('new')])).code, 'MALFORMED_OUTPUT');
const completedWithWrongModel = [meta, context('old'), context('new', 'different'), done('new')];
assert.equal(judge(parse([...completedWithWrongModel, context('new')])).status, 'INDETERMINATE',
  'a context after completion cannot replace the model observed before completion');
const completedWithRightModel = [meta, context('old'), context('new'), done('new')];
assert.equal(judge(parse([...completedWithRightModel, context('new', 'different'), context('new')])).status,
  'INDETERMINATE', 'a later matching context cannot hide a conflicting post-completion model');
assert.equal(judge(parse([...completedWithRightModel, context('new')])).status, 'SUCCEEDED');
console.log('duplicate contexts, latest settings, baseline preservation, stale, extra and invalid turns PASS');
