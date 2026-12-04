#!/usr/bin/env node
// server/ 경계 검사를 표준 CI 러너(scripts/ci/run-all-tests.mjs)에 연결하는 얇은 래퍼.
// server/ 의존성(npm ci) 없이도 돌아야 하므로 server/ 코드를 실행하지 않고 정적 검사만 한다.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { checkServerBoundary } from "./ci/check-server-boundary.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..");

assert.deepEqual(checkServerBoundary({ root: repoRoot }), [], "server/ 밖 코드가 server/를 import한다");

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "server-boundary-"));
try {
  fs.mkdirSync(path.join(sandbox, "scripts"), { recursive: true });
  fs.mkdirSync(path.join(sandbox, "server"), { recursive: true });
  // 정적 검사기는 텍스트 기반이라 이 파일 안의 문자열 리터럴 속 import 문장도 잡는다.
  // 그래서 위반 예시는 리터럴로 쓰지 않고 조립한다.
  const leak = ["export * from ", JSON.stringify("../server/src/app.mjs"), ";\n"].join("");
  fs.writeFileSync(path.join(sandbox, "scripts", "leak.mjs"), leak);
  const violations = checkServerBoundary({ root: sandbox });
  assert.equal(violations.length, 1, "위반 예시를 잡지 못했다");
} finally {
  fs.rmSync(sandbox, { recursive: true, force: true });
}

process.stdout.write("test-server-boundary: OK\n");
