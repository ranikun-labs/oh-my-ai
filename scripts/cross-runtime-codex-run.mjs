#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { runCodexRequest, releaseWriterLock } from "./lib/cross-runtime-codex-runner.mjs";

export async function main(args, run = runCodexRequest, read = readFileSync) {
  // Operator-only: clear a Writer lock after confirming no recorded process is alive. See releaseWriterLock.
  if (args[0] === "--release-writer-lock") {
    if (args.length !== 6 || args[2] !== "--by" || args[4] !== "--reason") {
      return { exitCode: 2, error: "Usage: node scripts/cross-runtime-codex-run.mjs --release-writer-lock <taskId> --by <who> --reason <text>" };
    }
    const result = releaseWriterLock(args[1], { by: args[3], reason: args[5] });
    return { exitCode: result.status === "RELEASED" ? 0 : 3, result };
  }
  if (args.length !== 4 || args[0] !== "--request" || args[2] !== "--prompt") {
    return { exitCode: 2, error: "Usage: node scripts/cross-runtime-codex-run.mjs --request <json> --prompt <txt>" };
  }
  try {
    const request = JSON.parse(read(args[1], "utf8"));
    request.promptText = read(args[3], "utf8");
    const result = await run(request);
    return { exitCode: { SUCCEEDED: 0, BLOCKED: 3, INDETERMINATE: 4, FAILED: 5 }[result.status] ?? 4, result };
  } catch {
    return { exitCode: 3, result: { status: "BLOCKED", code: "REQUEST_INVALID",
      attemptBoundary: { claim_status: "NOT_ACQUIRED", dispatch_status: "NOT_RUN" } } };
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const response = await main(process.argv.slice(2));
  if (response.error) console.error(response.error);
  else console.log(JSON.stringify(response.result));
  process.exitCode = response.exitCode;
}
