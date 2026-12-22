#!/usr/bin/env node
// RPL-225 진입점 설정 해석 시험. 실제 해석 경로를 탄다(configuredLevel 주입을 쓰지 않는다).
// 자식 프로세스를 설치 폴더와 다른 작업 폴더에서 띄우고, 환경은 명시한 값만 넘긴다.
// 확인: (c) 프로필 파일 없음은 careful (d) 설정 없음은 report (e) 설치 폴더 값 없이 프로필 이름만 있으면 careful.
// 프로필 파일 안의 승인 레벨·프리셋 항목은 쓰기 가드에 막혀 이 시험에 넣지 않는다(NOT_RUN으로 보고한다).
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const entryUrl = pathToFileURL(path.join(here, "lib", "jira-ticket-runtime-entry.mjs")).href;
const install = fs.mkdtempSync(path.join(os.tmpdir(), "rpl225-install-"));
const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), "rpl225-cwd-"));

// 자식 프로세스에서 진입점 설정 해석만 출력한다. 환경은 이 목록 밖의 값을 넘기지 않는다.
function resolveIn(env) {
  const code = "const m = await import(process.argv[1]); process.stdout.write(m.configuredApprovalLevel({}));";
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", code, entryUrl], {
    cwd: elsewhere,
    env: { PATH: process.env.PATH ?? "", HOME: elsewhere, ...env },
    encoding: "utf8",
  });
  assert.equal(result.status, 0, `child failed: ${result.stderr}`);
  return result.stdout.trim();
}

// (c) 프로필 이름은 줬지만 설치 폴더에 파일이 없으면 careful이다
assert.equal(resolveIn({ OH_MY_AI_HOME: install, HARNESS_PROFILE: "missing-profile" }), "careful");
console.log("PASS: named-profile-unreadable-is-careful");

// (d) 아무 설정이 없으면 기본값 report다
assert.equal(resolveIn({ OH_MY_AI_HOME: install }), "report");
console.log("PASS: no-settings-default-report");

// (e) 설치 폴더 값이 없으면 제품 저장소 쪽에서 프로필을 찾고, 없으니 careful이다
assert.equal(resolveIn({ HARNESS_PROFILE: "missing-profile" }), "careful");
console.log("PASS: no-install-root-named-profile-is-careful");

console.log("jira-ticket approval config resolution passed: 3 cases");
