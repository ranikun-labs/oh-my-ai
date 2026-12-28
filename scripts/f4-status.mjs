#!/usr/bin/env node
// RPL-120: read-only F4 status list. Usage: node scripts/f4-status.mjs --input <file> --state-root <dir> [--json]
// The input is the same file that scripts/f4-e2e-driver.mjs --execute reads. It writes nothing. Logic: lib/f4-status.mjs.
import { main } from "./lib/f4-status.mjs";

const result = main(process.argv.slice(2));
if (result.stdout) process.stdout.write(result.stdout);
if (result.stderr) process.stderr.write(result.stderr);
process.exitCode = result.exitCode;
