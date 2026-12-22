#!/usr/bin/env node
// ohmyai / oh-my-ai 파사드 테스트: doctor 의 설치·안전 훅 점검.
// doctor 1회가 실제 setup.sh 점검 때문에 수 초 걸려, 러너의 파일별 300초 제한에 여유를 두려고 파일을 나눴다.
// 경로는 모두 임시 디렉터리 안이고 네트워크를 쓰지 않는다(test-oh-my-ai-cli-doctor-install.mjs 와 같다).

import { assert, fs, path, test, cli, makeFixture, finish } from "./lib/oh-my-ai-cli-test-kit.mjs";

test("doctor: prints bootstrap hint when ohmyai entrypoints are absent", () => {
  const sb = makeFixture("doctor-bootstrap");
  const r = cli(sb, ["doctor"]);
  assert.match(r.stdout, /=== bootstrap/);
  assert.match(r.stdout, /\.\/setup\.sh --install-shared --dry-run/);
  assert.match(r.stdout, /Windows Native/);
});

// RPL-214: CLI 부재 시 훅 래퍼는 무음 no-op 이므로 "안전 훅 미보장"으로 경고하고, strict 에서는 실패로 본다.
test("doctor: CLI absent -> safe hooks NOT guaranteed warning; strict fails with safe-hook reason", () => {
  const sb = makeFixture("doctor-safe-hook-absent");
  const r = cli(sb, ["doctor"]);
  assert.match(r.stdout, /=== 안전 훅 보장/);
  assert.match(r.stdout, /claude 안전 훅 미보장/);
  assert.match(r.stdout, /WARN CLI\(oh-my-ai\) absent: 훅 래퍼가 무음 no-op/);
  assert.match(r.stdout, /codex 안전 훅 +미보장/);
  assert.match(r.stdout, /PreToolUse·Stop 가드가 없습니다/);
  assert.doesNotMatch(r.stdout, /safe-hook CLI not ready/);
  const strict = cli(sb, ["doctor", "--strict"]);
  assert.match(strict.stdout, /safe-hook CLI not ready/);
  assert.notEqual(strict.status, 0);
});

// RPL-214 MINOR-1: 링크는 있지만 실행 비트가 없으면 훅 래퍼([ -x ])는 CLI를 부르지 않는다. 미보장으로 나와야 한다.
test("doctor: CLI link present but not executable -> safe hooks NOT guaranteed", () => {
  const sb = makeFixture("doctor-safe-hook-noexec");
  fs.mkdirSync(sb.bin, { recursive: true });
  fs.symlinkSync(path.join(sb.clone, "scripts", "oh-my-ai.mjs"), path.join(sb.bin, "oh-my-ai"));
  fs.chmodSync(path.join(sb.clone, "scripts", "oh-my-ai.mjs"), 0o644);
  const r = cli(sb, ["doctor"]);
  assert.match(r.stdout, /oh-my-ai CLI +not-executable/);
  assert.match(r.stdout, /claude 안전 훅 미보장/);
  assert.match(r.stdout, /WARN CLI\(oh-my-ai\) not-executable/);
  assert.doesNotMatch(r.stdout, /oh-my-ai CLI +ready/);
  const strict = cli(sb, ["doctor", "--strict"]);
  assert.match(strict.stdout, /safe-hook CLI not ready/);
  assert.equal(strict.status, 1, `strict exit must be 1 for not-executable CLI:\n${strict.stdout}\n${strict.stderr}`);
});

finish("oh-my-ai cli tests (doctor)");
