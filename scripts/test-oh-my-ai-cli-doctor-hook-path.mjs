#!/usr/bin/env node
// ohmyai / oh-my-ai 파사드 테스트: doctor 의 CLI 준비 상태와 훅 래퍼 경로 점검.
// 실제 setup.sh 를 부르는 명령이 1회에 수 초 걸려, 러너의 파일별 300초 제한에 여유를 두려고 파일을 나눴다.
// 경로는 모두 임시 디렉터리 안이고 네트워크를 쓰지 않는다(test-oh-my-ai-cli-doctor-install.mjs 와 같다).

import { assert, fs, path, test, cli, makeFixture, finish } from "./lib/oh-my-ai-cli-test-kit.mjs";

test("doctor: CLI present -> CLI ready line, no safe-hook CLI failure in strict", () => {
  const sb = makeFixture("doctor-safe-hook-ready");
  fs.mkdirSync(sb.bin, { recursive: true });
  fs.symlinkSync(path.join(sb.clone, "scripts", "oh-my-ai.mjs"), path.join(sb.bin, "oh-my-ai"));
  const r = cli(sb, ["doctor"]);
  assert.match(r.stdout, /oh-my-ai CLI +ready/);
  assert.doesNotMatch(r.stdout, /WARN CLI\(oh-my-ai\)/);
  const strict = cli(sb, ["doctor", "--strict"]);
  assert.doesNotMatch(strict.stdout, /safe-hook CLI not ready/);
});

// RPL-214 (#444 후속, MAJOR 거짓 성공): 훅 래퍼는 LOCAL_BIN을 보지 않고 $HOME/.local/bin/oh-my-ai 를 하드코딩해 부른다.
// LOCAL_BIN 에만 CLI가 있으면 훅은 무음 no-op 인데 doctor 가 "보장됨"으로 말하면 안 된다.
test("doctor: LOCAL_BIN differs from hook wrapper path -> safe hooks NOT guaranteed (no false success)", () => {
  const sb = makeFixture("doctor-safe-hook-localbin-mismatch");
  const customBin = path.join(sb.base, "custom-bin");
  fs.mkdirSync(customBin, { recursive: true });
  fs.symlinkSync(path.join(sb.clone, "scripts", "oh-my-ai.mjs"), path.join(customBin, "oh-my-ai"));
  fs.chmodSync(path.join(sb.clone, "scripts", "oh-my-ai.mjs"), 0o755);
  const r = cli(sb, ["doctor"], { LOCAL_BIN: customBin });
  assert.match(r.stdout, /claude 안전 훅 미보장/, r.stdout);
  assert.match(r.stdout, /codex 안전 훅 +미보장/, r.stdout);
  assert.match(r.stdout, /WARN LOCAL_BIN\(.*\)이 훅 래퍼 경로\(.*\.local\/bin\)와 다릅니다/, r.stdout);
  assert.doesNotMatch(r.stdout, /claude 안전 훅 보장됨/);
  // 훅 래퍼가 실제로 보는 경로는 비어 있으므로 CLI 줄도 ready 가 아니어야 한다.
  assert.doesNotMatch(r.stdout, /oh-my-ai CLI +ready/);
  const strict = cli(sb, ["doctor", "--strict"], { LOCAL_BIN: customBin });
  assert.equal(strict.status, 1, `strict must fail when hook wrapper path has no CLI:\n${strict.stdout}`);
});

test("doctor: default LOCAL_BIN equals hook wrapper path -> no mismatch warning", () => {
  const sb = makeFixture("doctor-safe-hook-localbin-default");
  fs.mkdirSync(sb.bin, { recursive: true });
  fs.symlinkSync(path.join(sb.clone, "scripts", "oh-my-ai.mjs"), path.join(sb.bin, "oh-my-ai"));
  const r = cli(sb, ["doctor"]);
  assert.match(r.stdout, /oh-my-ai CLI +ready/);
  assert.doesNotMatch(r.stdout, /훅 래퍼 경로\(.*\)와 다릅니다/);
});

finish("oh-my-ai cli tests (doctor hook path)");
