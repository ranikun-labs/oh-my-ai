#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { execute } from './lib/tech-hive-publish-ledger.mjs';

try {
  const [command, ...args] = process.argv.slice(2);
  const options = Object.fromEntries(['space', 'source', 'catalog', 'issue', 'step', 'ticket', 'lookup']
    .map(name => [name, { type: 'string' }]));
  options['retry-approved'] = { type: 'boolean' };
  const { values } = parseArgs({ args, options });
  const result = execute(command, values);
  console.log(JSON.stringify(result));
  process.exitCode = result.exit;
} catch (error) {
  console.log(JSON.stringify({ action: 'stop', error: error.message }));
  process.exitCode = 2;
}
