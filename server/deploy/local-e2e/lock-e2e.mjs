#!/usr/bin/env node
// B-LOCK만 단독으로 실행한다(RPL-547). 이미 떠 있는 하네스(up.sh)에 실제 HTTP로 붙는다. 브라우저를 쓰지 않는다.
// 사용: LOCAL_E2E_RUN_DIR=<run> [MAX_ATTEMPTS=5] [RESEND_COOLDOWN_SECONDS=1] [ATTEMPT_LOCKOUT_SECONDS=<초>] node lock-e2e.mjs
import { randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as F from "./lib-flow.mjs";
import { runLock, runLoginLock, runLockExpire } from "./lock-block.mjs";

const rows = [];
const logLines = [];
const rec = (id, status, note) => { rows.push({ id, status }); const line = `${status.padEnd(8)} ${id} | ${note ?? ""}`; logLines.push(line); console.log(line); };
const ok = (id, cond, note) => rec(id, cond ? "PASS" : "FAIL", note);
const blocked = (ids, why) => ids.forEach((id) => rec(id, "BLOCKED", why));
const peek = async (email) => { const r = await F.shim(`/__local-e2e/mailbox?email=${encodeURIComponent(email)}`); try { return JSON.parse(r.text).code ?? null; } catch { return null; } };
const counts = async (email) => { const r = await F.shim(`/__local-e2e/mailbox-counts?email=${encodeURIComponent(email)}`); try { const j = JSON.parse(r.text); return { sent: j.sent, notice: j.notice }; } catch { return { sent: -1, notice: -1 }; } };
const newUser = () => { const s = randomBytes(4).toString("hex"); return { loginId: `bf-${s}`, email: `bf-${s}@example.test`, password: `Pw-${randomBytes(9).toString("base64url")}!` }; };

// 단축 기동(LOGIN_LOCKOUT_SECONDS 또는 ATTEMPT_LOCKOUT_SECONDS 지정)이면 만료 시나리오만, 아니면 기본(900초) 시나리오만 실행한다. 기본 시나리오의 판정은 바꾸지 않는다.
if (process.env.LOGIN_LOCKOUT_SECONDS || process.env.ATTEMPT_LOCKOUT_SECONDS) await runLockExpire({ F, rec, ok, peek, counts, newUser, blocked });
else {
  await runLock({ F, rec, ok, peek, counts, newUser, blocked });
  await runLoginLock({ F, rec, ok, peek, newUser, blocked });
}
const c = {}; for (const r of rows) c[r.status] = (c[r.status] ?? 0) + 1;
console.log(JSON.stringify(c));
if ((c.FAIL ?? 0) >= 1) process.exitCode = 1;
// 실행 로그(RUN_DIR). 머리말에 실제 실행한 하네스 커밋 SHA와 작업 트리 상태를 남긴다(비밀값 없음).
try {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const git = (a) => { try { return execFileSync("git", ["-C", here, ...a], { encoding: "utf8" }).trim(); } catch { return "UNKNOWN"; } };
  const dirty = (() => { try { return execFileSync("git", ["-C", here, "status", "--porcelain", "--", "."], { encoding: "utf8" }).trim() === "" ? "깨끗함" : "수정됨(dirty)"; } catch { return "UNKNOWN"; } })();
  const mode = process.env.LOGIN_LOCKOUT_SECONDS || process.env.ATTEMPT_LOCKOUT_SECONDS ? `단축 기동(LOGIN_LOCKOUT_SECONDS=${process.env.LOGIN_LOCKOUT_SECONDS ?? "-"}, ATTEMPT_LOCKOUT_SECONDS=${process.env.ATTEMPT_LOCKOUT_SECONDS ?? "-"}): 900초 자체 경과 검증이 아니다` : "기본(900초) 기동";
  const out = process.env.LOCAL_E2E_RUN_DIR;
  if (out) fs.writeFileSync(path.join(out, "RUN-LOG-lock.md"), `# lock-e2e 실행 로그 (RPL-547, ${process.env.LOCAL_E2E_ROUND ?? "-"}, 하네스 HEAD ${git(["rev-parse", "HEAD"])} 작업 트리 ${dirty}, ${new Date().toISOString()})\n기동 방식: ${mode}\n\n\`\`\`\n${logLines.join("\n")}\n${JSON.stringify(c)}\n\`\`\`\n`);
} catch (e) { console.log(`INFO     B-LOG 기록 실패: ${String(e).slice(0, 80)}`); }
