#!/usr/bin/env node
// RPL-197 Tech Hive publish step ledger CLI (no remote calls).
//   begin  --subject <canonical-url-or-id> --steps detail,catalog[,jira_link] [--new]   (--new only after a DONE run)
//   claim  --subject <s> --step <name> --owner <session-id>   atomically, BEFORE the remote write (exit 1 if not claimable);
//          prints the idempotency key the page must carry as its marker, and the write deadline (5 min)
//   heartbeat --subject <s> --step <name> --owner <session-id> extend the 15-minute claim lease during a slow write
//   record --subject <s> --step <name> --status done|failed|unknown|skipped|pending [--owner <id>] [--ref <id>]
//          [--version <n>] [--error <msg>] [--note <msg>] [--reconciled <reread evidence>] [--verified]
//          (--verified only after a readback by marker confirmed the page)
//   plan   --subject <s>      prints the steps to run next (done steps are never repeated)
//   report --subject <s>      exit 0 DONE, 3 PARTIAL, 4 FAILED, 5 NOT_STARTED, 6 UNVERIFIED (done but not readback-verified)
import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";
import { claimStep, heartbeat, loadRun, nextSteps, recordStep, summarize } from "./lib/tech-hive-publish-ledger.mjs";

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

const [command, ...args] = process.argv.slice(2);
const subject = option(args, "--subject");
if (!command || !subject) {
  fail("usage: tech-hive-publish-ledger.mjs <begin|claim|heartbeat|record|plan|report> --subject <canonical-url-or-id> [...]");
}
const file = ledgerFile(subject);

try {
  if (command === "begin") {
    const steps = String(option(args, "--steps") || "").split(",").map((s) => s.trim()).filter(Boolean);
    const data = loadRun(file, subject, { steps, fresh: args.includes("--new") });
    process.stdout.write(`${summarize(data).text}\n`);
  } else if (command === "claim") {
    const step = option(args, "--step");
    if (!step) fail("--step is required");
    const claim = claimStep(file, subject, step, { owner: option(args, "--owner") });
    process.stdout.write(`claimed: ${step}\nidempotency key: ${claim.key}\nwrite deadline: ${claim.write_deadline}\n`);
  } else if (command === "heartbeat") {
    const step = option(args, "--step");
    if (!step) fail("--step is required");
    heartbeat(file, subject, step, { owner: option(args, "--owner") });
    process.stdout.write(`lease extended: ${step}\n`);
  } else if (command === "record") {
    const step = option(args, "--step");
    if (!step) fail("--step is required");
    const version = option(args, "--version");
    recordStep(file, subject, step, {
      status: option(args, "--status"),
      ref: option(args, "--ref"),
      version: version === undefined ? undefined : Number(version),
      error: option(args, "--error"),
      note: option(args, "--note"),
      owner: option(args, "--owner"),
      reconciled: option(args, "--reconciled"),
      verified: args.includes("--verified"),
    });
    process.stdout.write(`recorded: ${step}\n`);
  } else if (command === "plan") {
    const plan = nextSteps(loadRun(file, subject));
    process.stdout.write(plan.length ? `${plan.map((s) => `${s.action}: ${s.name}`).join("\n")}\n` : "nothing to run\n");
  } else if (command === "report") {
    const summary = summarize(loadRun(file, subject));
    process.stdout.write(`${summary.text}\n`);
    process.exit({ DONE: 0, PARTIAL: 3, FAILED: 4, NOT_STARTED: 5, UNVERIFIED: 6 }[summary.status]);
  } else {
    fail(`unknown command: ${command}`);
  }
} catch (error) {
  fail(error.message, 1);
}
