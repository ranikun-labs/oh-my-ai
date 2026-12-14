// 공개/Owner 경계 정적 테스트 (RPL-464). 소스를 읽어 import 관계와 Owner 컨텍스트 위조 거부를 고정한다. AWS를 호출하지 않는다.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createOwnerContext, isOwnerContext, createOperator } from "../beta/operator.mjs";
import { BetaInputError } from "../beta/common.mjs";

const betaDir = join(dirname(fileURLToPath(import.meta.url)), "..", "beta");
const PUBLIC_MODULES = ["application-store.mjs", "invite-store.mjs", "signup-store.mjs", "public-response.mjs"];
const read = (name) => readFileSync(join(betaDir, name), "utf8");
const importsOf = (src) => [...src.matchAll(/^\s*import[\s\S]*?from\s+["']([^"']+)["']/gm)].map((m) => m[1]);

test("공개 경로 모듈은 operator.mjs를 import하지 않는다(정적 검사)", () => {
  for (const name of PUBLIC_MODULES) {
    const imports = importsOf(read(name));
    const bad = imports.filter((p) => /operator/.test(p));
    assert.deepEqual(bad, [], `${name}이 operator를 import한다`);
  }
});

test("공통 모듈 common.mjs와 invite-token.mjs도 operator.mjs를 import하지 않는다", () => {
  for (const name of ["common.mjs", "invite-token.mjs"]) {
    assert.deepEqual(importsOf(read(name)).filter((p) => /operator/.test(p)), [], name);
  }
});

test("공개 응답 모듈은 어떤 모듈도 import하지 않는다(순수 변환)", () => {
  assert.deepEqual(importsOf(read("public-response.mjs")), []);
});

test("공개 경로 모듈에 Owner 전용 함수와 ownerApproved 플래그가 남아 있지 않다", () => {
  for (const name of PUBLIC_MODULES) {
    const src = read(name);
    assert.equal(/reissueInvite|recoverSignupTicket|ownerApproved/.test(src), false, `${name}에 Owner 전용 흔적`);
  }
  for (const name of readdirSync(betaDir)) {
    assert.equal(read(name).includes("ownerApproved"), false, `${name}에 ownerApproved 없음`);
  }
});

test("Owner 컨텍스트: 일반 객체·복사본·원시값은 거부하고, 승인 근거가 없으면 만들 수 없다", () => {
  const real = createOwnerContext({ approvalRef: "RPL-464-boundary" });
  assert.equal(isOwnerContext(real), true);
  assert.equal(isOwnerContext({ ownerApproved: true }), false);
  assert.equal(isOwnerContext({ ...real }), false, "복사본은 WeakSet에 없다");
  assert.equal(isOwnerContext(undefined), false);
  assert.equal(isOwnerContext("owner"), false);
  assert.throws(() => createOwnerContext({}), BetaInputError);
  assert.throws(() => createOwnerContext({ approvalRef: "   " }), BetaInputError);
});

test("Owner 함수는 위조 컨텍스트를 받으면 저장소를 건드리기 전에 거부한다", async () => {
  const calls = [];
  const client = { send: async (cmd) => { calls.push(cmd.constructor.name); return {}; } };
  const operator = createOperator({
    client,
    commands: { GetCommand: class {}, PutCommand: class {}, UpdateCommand: class {}, DeleteCommand: class {}, QueryCommand: class {}, TransactWriteCommand: class {} },
    tableName: "x",
  });
  await assert.rejects(operator.reissueInvite({ ownerApproved: true }, { email: "a@example.com" }), BetaInputError);
  await assert.rejects(operator.recoverSignupTicket({ ownerApproved: true }, { email: "a@example.com" }), BetaInputError);
  assert.deepEqual(calls, [], "거부 시 저장소 호출이 없다");
});
