// 저장소 루트 ./install 부트스트랩의 설치 본체: 한 줄 설치 진입점.
// 기존 setup.sh 모드를 순서대로 호출한다: doctor(읽기 전용) → install-shared → install-core(Claude+Codex Core 링크).
// 충돌이 하나라도 보이면 아무것도 바꾸지 않고 중단한다. 기존 경로는 절대 덮어쓰지 않는다.
// `oh-my-ai install`/`oh-my-ai update`는 scripts/lib/oh-my-ai-facade.mjs가 담당한다(기본 dry-run, --apply).
// 이 파일은 그 CLI 경로를 대체하지 않는다.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

// 요약·픽스처 검증용 표시 목록이다. 실제 링크 대상은 setup.sh --install-core가 skill-discovery의 core tier로 정한다.
const CORE_SKILLS = ["dev-main-flow", "adaptive-goal-closure", "senior", "f1", "project-context", "engineering-communication-ko"];

// 충돌·손상 신호. setup.sh doctor 출력의 상태 토큰(줄 끝 또는 ':' 앞)만 본다.
// 경로 안의 단어(예: ~/conflict-home)에는 반응하지 않도록 토큰 경계를 엄격히 한다.
const CONFLICT_LINE = /(^|[\s:])(conflict|dangling|stale-source|source-missing|legacy-dir-link|exists-local|exists-symlink|blocked)(:|\s*$)|discovery: failed/;

export function runInstall(repoRoot) {
  return install(repoRoot);
}

function install(repoRoot) {
  console.log("=== oh-my-ai install: 1/3 읽기 전용 점검 ===");
  const conflicts = [];
  for (const mode of ["--doctor", "--doctor-dev-main-flow"]) {
    // doctor 모드는 종료 코드로 실패를 주지 않으므로 출력 줄만 본다 (dev-main-flow doctor는 미설치면 1을 반환할 수 있음).
    const out = runSetup(repoRoot, mode).out;
    for (const line of out.split("\n")) {
      if (CONFLICT_LINE.test(line) && !/^\s*(managed|ok|ready):/.test(line)) conflicts.push(line.trimEnd());
    }
  }
  if (conflicts.length > 0) {
    console.log("");
    console.log("중단: 이 저장소가 관리하지 않는 기존 항목과 충돌했습니다. 아무 것도 바꾸지 않았습니다.");
    for (const line of conflicts) console.log(`  ${line}`);
    console.log("위 경로를 직접 백업하거나 정리한 뒤 같은 명령을 다시 실행하세요. oh-my-ai는 기존 파일을 덮어쓰지 않습니다.");
    return 1;
  }
  console.log("충돌 없음.");

  console.log("");
  console.log("=== oh-my-ai install: 2/3 공용 지침·CLI·훅 연결 (install-shared) ===");
  const shared = runSetup(repoRoot, "--install-shared");
  if (shared.status !== 0) {
    return failWith("install-shared가 완료되지 않았습니다", shared.out);
  }

  console.log("");
  console.log("=== oh-my-ai install: 3/3 Core Skill 연결 (Claude + Codex) ===");
  const core = runSetup(repoRoot, "--install-core");
  if (core.status !== 0) {
    return failWith("install-core가 완료되지 않았습니다", core.out);
  }

  printSummary(repoRoot, shared.out);
  return 0;
}

// setup.sh 한 모드를 실행하고 출력을 모아 돌려준다. 실패 시 호출자가 출력을 보여준다.
function runSetup(repoRoot, mode) {
  const result = spawnSync("bash", [path.join(repoRoot, "setup.sh"), mode], {
    cwd: repoRoot,
    encoding: "utf8",
    env: process.env,
  });
  const out = `${result.stdout ?? ""}${result.stderr ?? ""}${result.error ? result.error.message : ""}`;
  return { status: result.error ? 1 : result.status ?? 1, out };
}

function printSummary(repoRoot, sharedOut) {
  const home = os.homedir();
  const claudeDir = process.env.CLAUDE_DIR || path.join(home, ".claude");
  const codexDir = process.env.CODEX_DIR || path.join(home, ".codex");
  const agentDir = process.env.AGENT_DIR || path.join(home, ".agents");
  const localBin = process.env.LOCAL_BIN || path.join(home, ".local", "bin");

  const linked = (p) => (isLinkOrFile(p) ? "연결됨" : "없음");
  const skillsOk = (dir) => CORE_SKILLS.filter((s) => isLinkOrFile(path.join(dir, s, "SKILL.md"))).length;

  const runtimeLines = sharedOut
    .split("\n")
    .filter((line) => /^(Claude|Codex): /.test(line))
    .map((line) => `  - ${line.trim()}`);

  console.log("");
  console.log(`=== oh-my-ai 설치 완료 (저장소: ${repoRoot}) ===`);
  console.log(`Claude 지침(CLAUDE.md): ${linked(path.join(claudeDir, "CLAUDE.md"))} — ${path.join(claudeDir, "CLAUDE.md")}`);
  console.log(`Codex 지침(AGENTS.md): ${linked(path.join(codexDir, "AGENTS.md"))} — ${path.join(codexDir, "AGENTS.md")}`);
  console.log(`CLI(oh-my-ai, harness-event): ${linked(path.join(localBin, "oh-my-ai"))} / ${linked(path.join(localBin, "harness-event"))} — ${localBin}`);
  console.log(`Core 스킬 Claude ${skillsOk(path.join(claudeDir, "skills"))}/${CORE_SKILLS.length}개 — ${path.join(claudeDir, "skills")}`);
  console.log(`Core 스킬 Codex ${skillsOk(path.join(agentDir, "skills"))}/${CORE_SKILLS.length}개 — ${path.join(agentDir, "skills")}`);
  if (runtimeLines.length > 0) {
    console.log("런타임 훅 상태:");
    for (const line of runtimeLines) console.log(line);
  }
  console.log("");
  console.log("다음 단계:");
  console.log("  1. Codex를 열고 /hooks 를 한 번 실행해 oh-my-ai 훅을 신뢰(trust)로 승인하세요. 자동 승인되지 않습니다.");
  console.log("  2. 이후 최신화는 이 저장소에서 `oh-my-ai update` 한 줄이면 됩니다.");

  const onPath = (process.env.PATH || "").split(path.delimiter).some((p) => p && path.resolve(p) === path.resolve(localBin));
  if (!onPath) {
    console.log("");
    console.log("참고: ~/.local/bin 이 PATH에 없습니다. 셸 설정 파일(~/.bashrc 또는 ~/.zshrc)에 아래 한 줄을 추가한 뒤 새 터미널을 여세요.");
    console.log('  export PATH="$HOME/.local/bin:$PATH"');
  }
}

// 링크가 살아 있는지(대상이 존재하는지) 확인한다. 끊어진 링크는 false.
function isLinkOrFile(p) {
  return fs.existsSync(p);
}

function stop(message) {
  console.error(message);
  return 1;
}

function failWith(headline, output) {
  console.error(`중단: ${headline}. 아래 출력을 확인하세요.`);
  const relevant = output.split("\n").filter((line) => line.trim()).slice(-30);
  for (const line of relevant) console.error(`  ${line}`);
  return 1;
}

// ./install 에서 직접 실행될 때만 설치를 수행한다. import 시에는 부수효과가 없다.
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(runInstall(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..")));
}
