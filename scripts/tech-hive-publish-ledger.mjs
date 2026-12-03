#!/usr/bin/env node
// RPL-197 Tech Hive publish step ledger CLI (no remote calls). One automatic write per key:
// a dispatched write is never repeated; only a person-approved rewrite may write it again.
// Every command that changes a step goes through the same library transitions as publishStep,
// and every change after a claim needs that claim's --epoch (compare-and-set: STALE changes nothing).
//   begin  --subject <canonical-url-or-id> --steps detail,catalog[,jira_link] [--new]   (--new only after a DONE run)
//   claim  --subject <s> --step <name> --owner <session-id>   atomically, BEFORE the remote write (exit 1 if not claimable);
//          prints the epoch, the idempotency key the page must carry as its marker, and the claim's write deadline
//   heartbeat --subject <s> --step <name> --owner <session-id> extend the claim lease while still before the dispatch
//   dispatch  --subject <s> --step <name> --epoch <n> --owner <session-id>
//          run AFTER the pre-write marker lookup found nothing and BEFORE the remote write. Exit 0 = the write may be
//          sent now; exit 1 (STALE) = do not write. A dispatched key is never written again automatically.
//   record --subject <s> --step <name> --epoch <n> --status done|failed|skipped|unconfirmed [--owner <id>] [--ref <id>]
//          [--version <n>] [--error <msg>] [--note <msg>] [--reconciled <reread evidence>] [--verified]
//          claimed -> done needs --verified (pre-write lookup found exactly that page); dispatched -> done is
//          UNVERIFIED unless --verified (readback by marker); dispatched -> unconfirmed for timeouts or ambiguous results;
//          claimed -> failed only for a write that was never dispatched. Anything else is refused (exit 1). --epoch is required (exit 2).
//   reconcile --subject <s> --step <name> --epoch <n> --found <id[,id]|none>
//          applies a marker lookup taken under the epoch it reports. Also the audit of a done step: exactly its id keeps it
//          done; two or more ids make it DUPLICATE; none makes it UNVERIFIED. (CAS: a stale epoch is refused, exit 1)
//   rewrite --subject <s> --step <name> --evidence "<reread>" --approved-by <person>
//          the only way to write an unconfirmed step again (D1 override); bumps the epoch and opens the settle window
//   plan   --subject <s>      prints the steps to run next (done steps are never repeated)
//   report --subject <s>      exit 0 DONE, 3 PARTIAL, 4 FAILED, 5 NOT_STARTED, 6 UNVERIFIED (dispatched write not confirmed, or done but not read back, or rewritten and not yet settled), 7 DUPLICATE
// Test-only: OH_MY_AI_LEDGER_NOW_MS=<epoch ms> replaces the wall clock so tests can move past the claim lease. Not for production use.
import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";
import { allowRewrite, claimStep, dispatchStep, heartbeat, loadRun, nextSteps, recordStep, reconcileWithLookup, summarize } from "./lib/tech-hive-publish-ledger.mjs";

function option(args, name) {
  const index = args.indexOf(name);
  return index === -1 ? undefined : args[index + 1];
}

function fail(message, code = 2) {
  process.stderr.write(`${message}\n`);
  process.exit(code);
}

function ledgerFile(subject, env = process.env) {
  const base = env.XDG_STATE_HOME || path.join(env.HOME || os.homedir(), ".local", "state");
  const key = crypto.createHash("sha256").update(subject).digest("hex").slice(0, 24);
  return path.join(base, "oh-my-ai", "tech-hive", "publish-runs", `${key}.json`);
}

function clock(env = process.env) {
  if (env.OH_MY_AI_LEDGER_NOW_MS === undefined) return Date.now();
  const ms = Number(env.OH_MY_AI_LEDGER_NOW_MS);
  if (!Number.isInteger(ms)) fail("OH_MY_AI_LEDGER_NOW_MS must be an integer (epoch ms)");
  return ms;
}

const [command, ...args] = process.argv.slice(2);
const subject = option(args, "--subject");
if (!command || !subject) {
  fail("usage: tech-hive-publish-ledger.mjs <begin|claim|heartbeat|dispatch|record|reconcile|rewrite|plan|report> --subject <canonical-url-or-id> [...]");
}
const file = ledgerFile(subject);
const now = clock();
const EXIT = { DONE: 0, PARTIAL: 3, FAILED: 4, NOT_STARTED: 5, UNVERIFIED: 6, DUPLICATE: 7 };

function epochArg(required) {
  const raw = option(args, "--epoch");
  const epoch = Number(raw);
  if (!Number.isInteger(epoch)) {
    if (required) fail("--epoch is required: the epoch that claim (or report) printed; nothing was changed");
    return undefined;
  }
  return epoch;
}

try {
  if (command === "begin") {
    const steps = String(option(args, "--steps") || "").split(",").map((s) => s.trim()).filter(Boolean);
    const data = loadRun(file, subject, { steps, fresh: args.includes("--new") });
    process.stdout.write(`${summarize(data).text}\n`);
  } else if (command === "claim") {
    const step = option(args, "--step");
    if (!step) fail("--step is required");
    const claim = claimStep(file, subject, step, { owner: option(args, "--owner"), now });
    process.stdout.write(`claimed: ${step}\nepoch: ${claim.epoch}\nidempotency key: ${claim.key}\nwrite deadline: ${claim.write_deadline}\n`);
  } else if (command === "heartbeat") {
    const step = option(args, "--step");
    if (!step) fail("--step is required");
    heartbeat(file, subject, step, { owner: option(args, "--owner"), now });
    process.stdout.write(`lease extended: ${step}\n`);
  } else if (command === "dispatch") {
    const step = option(args, "--step");
    if (!step) fail("--step is required");
    const result = dispatchStep(file, subject, step, { epoch: epochArg(true), owner: option(args, "--owner"), now });
    if (result.stale) fail(`STALE: ${step} is ${result.current_status} at epoch ${result.current_epoch}, not ${result.epoch}: do not write (${result.reason})`, 1);
    process.stdout.write(`dispatched: ${step} epoch ${result.epoch}; the write may be sent now, once\n`);
  } else if (command === "record") {
    const step = option(args, "--step");
    if (!step) fail("--step is required");
    const epoch = epochArg(true);
    const version = option(args, "--version");
    recordStep(file, subject, step, {
      epoch,
      status: option(args, "--status"),
      ref: option(args, "--ref"),
      version: version === undefined ? undefined : Number(version),
      error: option(args, "--error"),
      note: option(args, "--note"),
      owner: option(args, "--owner"),
      reconciled: option(args, "--reconciled"),
      verified: args.includes("--verified"),
      now,
    });
    process.stdout.write(`recorded: ${step}\n`);
  } else if (command === "reconcile") {
    const step = option(args, "--step");
    const epoch = epochArg(true);
    const found = option(args, "--found");
    if (!step) fail("--step is required");
    if (found === undefined) fail("--found is required: the marker lookup result, e.g. --found none or --found 910001");
    const ids = found === "none" ? [] : found.split(",").map((s) => s.trim()).filter(Boolean);
    const result = reconcileWithLookup(file, subject, step, { epoch, ids, now });
    process.stdout.write(`${result.stale ? "STALE: result discarded" : `reconciled: ${step} -> ${result.status}`}\n`);
    process.exit(result.stale ? 1 : 0);
  } else if (command === "rewrite") {
    const step = option(args, "--step");
    if (!step) fail("--step is required");
    const rewrite = allowRewrite(file, subject, step, { evidence: option(args, "--evidence"), approvedBy: option(args, "--approved-by"), now });
    process.stdout.write(`rewrite approved: ${step} (the next claim may write it once; settle after ${rewrite.settle_after}; the report keeps this record)\n`);
  } else if (command === "plan") {
    const plan = nextSteps(loadRun(file, subject));
    process.stdout.write(plan.length ? `${plan.map((s) => `${s.action}: ${s.name}`).join("\n")}\n` : "nothing to run\n");
  } else if (command === "report") {
    const summary = summarize(loadRun(file, subject));
    process.stdout.write(`${summary.text}\n`);
    process.exit(EXIT[summary.status]);
  } else {
    fail(`unknown command: ${command}`);
  }
} catch (error) {
  fail(error.message, 1);
}
