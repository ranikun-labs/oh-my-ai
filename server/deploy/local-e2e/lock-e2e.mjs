#!/usr/bin/env node
// B-LOCK만 단독으로 실행한다(RPL-547). 이미 떠 있는 하네스(up.sh)에 실제 HTTP로 붙는다. 브라우저를 쓰지 않는다.
// 사용: LOCAL_E2E_RUN_DIR=<run> [MAX_ATTEMPTS=5] [RESEND_COOLDOWN_SECONDS=1] [ATTEMPT_LOCKOUT_SECONDS=<초>] node lock-e2e.mjs
import { randomBytes } from "node:crypto";
import * as F from "./lib-flow.mjs";
import { runLock, runLoginLock } from "./lock-block.mjs";

const rows = [];
const rec = (id, status, note) => { rows.push({ id, status }); console.log(`${status.padEnd(8)} ${id} | ${note ?? ""}`); };
const ok = (id, cond, note) => rec(id, cond ? "PASS" : "FAIL", note);
const blocked = (ids, why) => ids.forEach((id) => rec(id, "BLOCKED", why));
const peek = async (email) => { const r = await F.shim(`/__local-e2e/mailbox?email=${encodeURIComponent(email)}`); try { return JSON.parse(r.text).code ?? null; } catch { return null; } };
const counts = async (email) => { const r = await F.shim(`/__local-e2e/mailbox-counts?email=${encodeURIComponent(email)}`); try { const j = JSON.parse(r.text); return { sent: j.sent, notice: j.notice }; } catch { return { sent: -1, notice: -1 }; } };
const newUser = () => { const s = randomBytes(4).toString("hex"); return { loginId: `bf-${s}`, email: `bf-${s}@example.test`, password: `Pw-${randomBytes(9).toString("base64url")}!` }; };

await runLock({ F, rec, ok, peek, counts, newUser, blocked });
await runLoginLock({ F, rec, ok, peek, newUser, blocked });
const c = {}; for (const r of rows) c[r.status] = (c[r.status] ?? 0) + 1;
console.log(JSON.stringify(c));
if ((c.FAIL ?? 0) >= 1) process.exitCode = 1;
