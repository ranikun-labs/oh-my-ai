#!/usr/bin/env node
// ohmyai / oh-my-ai 파사드 테스트: doctor 의 CLI 준비 상태와 훅 래퍼 경로 점검, install·update 의 마지막 줄 판정(RPL-205).
// 실제 setup.sh 를 부르는 명령이 1회에 수 초 걸려, 러너의 파일별 300초 제한에 여유를 두려고 파일을 나눴다.
// 경로는 모두 임시 디렉터리 안이고 네트워크를 쓰지 않는다(test-oh-my-ai-cli-doctor-install.mjs 와 같다).

import {
  assert, spawnSync, fs, path, test, cli, git, makeFixture, finish,
} from "./lib/oh-my-ai-cli-test-kit.mjs";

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

// RPL-205: 마지막 줄만 봐도 필수 Skill 누락을 알 수 있어야 한다. 원본 누락의 종료 코드는 0 으로 유지한다.
const lastLine = text => text.trimEnd().split("\n").at(-1);

test("RPL-205 install --apply: 정상은 OK, 필수 Skill 원본이 없으면 이름과 다음 행동을 담은 WARN(종료 0)으로 끝난다", () => {
  const sb = makeFixture("verdict-install");
  const ok = cli(sb, ["install", "--apply"]);
  assert.equal(ok.status, 0, `${ok.stdout}\n${ok.stderr}`);
  assert.match(lastLine(ok.stdout), /^ohmyai install: OK \(/);

  fs.rmSync(path.join(sb.clone, "skills", "senior"), { recursive: true });
  for (const dir of [sb.claude, sb.agents]) fs.unlinkSync(path.join(dir, "skills", "senior"));
  const warn = cli(sb, ["install", "--apply"]);
  assert.equal(warn.status, 0, `${warn.stdout}\n${warn.stderr}`);
  assert.match(lastLine(warn.stdout), /^ohmyai install: WARN .*필수 Skill 1개.*: senior\. 다음: .*install --apply/);
  assert.doesNotMatch(warn.stdout, /install: OK/);

  // 단계 실패(work-start 원본 없음)는 WARN 으로 낮추지 않는다.
  fs.rmSync(path.join(sb.clone, "skills", "work-start"), { recursive: true });
  const failed = cli(sb, ["install", "--apply"]);
  assert.equal(failed.status, 1, `${failed.stdout}\n${failed.stderr}`);
  assert.match(failed.stderr, /PARTIAL/);
  assert.doesNotMatch(failed.stdout, /install: (OK|WARN)/);
});

test("RPL-205 update --apply: 새로 받은 트리의 필수 목록으로 WARN 을 내고, 이름 충돌은 PARTIAL(종료 1)로 끝난다", () => {
  const sb = makeFixture("verdict-update");
  // 원격이 필수 ID 를 추가했지만 원본은 없다. 실행 중인 갱신 전 코드의 목록에는 이 ID 가 없다.
  const peer = path.join(sb.base, "peer");
  spawnSync("git", ["clone", "-q", sb.remote, peer], { encoding: "utf8" });
  const file = path.join(peer, "scripts", "lib", "skill-discovery.mjs");
  const text = fs.readFileSync(file, "utf8");
  const next = text.replace('  "work-assignment",\n]);', '  "work-assignment",\n  "future-core-fixture",\n]);');
  assert.notEqual(next, text);
  fs.writeFileSync(file, next);
  git(peer, ["commit", "-q", "-am", "peer core id"]);
  git(peer, ["push", "-q", "origin", "HEAD:master"]);

  const warn = cli(sb, ["update", "--apply"]);
  assert.equal(warn.status, 0, `${warn.stdout}\n${warn.stderr}`);
  assert.match(lastLine(warn.stdout), /^update --apply: WARN .*필수 Skill 1개.*: future-core-fixture\. 다음: /);
  assert.doesNotMatch(warn.stdout, /update --apply: OK/);

  const mine = path.join(sb.claude, "skills", "senior");
  fs.unlinkSync(mine);
  fs.mkdirSync(mine);
  fs.writeFileSync(path.join(mine, "mine.md"), "user\n");
  const conflict = cli(sb, ["update", "--apply"]);
  assert.equal(conflict.status, 1, `${conflict.stdout}\n${conflict.stderr}`);
  assert.match(conflict.stderr, /PARTIAL/);
  assert.match(conflict.stderr, /senior/);
  assert.doesNotMatch(conflict.stdout, /update --apply: (OK|WARN)/);
  assert.equal(fs.readFileSync(path.join(mine, "mine.md"), "utf8"), "user\n");
});

finish("oh-my-ai cli tests (doctor hook path, install/update verdict)");
