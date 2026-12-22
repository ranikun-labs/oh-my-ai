// RPL-205·RPL-481: 새 세션에서 Core Skill이 Claude(~/.claude/skills)와 Codex(~/.agents/skills)에 노출되는지 읽기 전용으로 확인한다.
// SessionStart 안내용이며 실패해도 세션을 막지 않는다(fail-open).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { codexPolicyGap } from "./oh-my-ai-facade.mjs";
import { discoverSkills, coreIdsOf, DEFAULT_REPO_ROOT } from "./skill-discovery.mjs";

// setup.sh 와 같은 기본 경로를 쓴다. 단, 호출자가 이 환경의 것이 아닌 claudeDir 만 주면(테스트·격리 실행)
// 실제 HOME 의 Codex 를 읽지 않고 그 claudeDir 옆의 .codex·.agents 만 본다.
function runtimeDirs({ claudeDir, codexDir, agentDir, env = process.env } = {}) {
  const home = env.HOME || os.homedir();
  const ownClaudeDir = env.CLAUDE_DIR || path.join(home, ".claude");
  const claude = claudeDir || ownClaudeDir;
  const own = path.resolve(claude) === path.resolve(ownClaudeDir);
  const base = own ? home : path.dirname(path.resolve(claude));
  return {
    claude,
    codex: codexDir || (own && env.CODEX_DIR) || path.join(base, ".codex"),
    agent: agentDir || (own && env.AGENT_DIR) || path.join(base, ".agents"),
  };
}

function entryExists(p) {
  try {
    fs.lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

// 런타임별 결과. missing = 링크가 없어 설치하면 생긴다. blocked = 같은 이름의 항목(끊어진 링크 등)이 막고 있어 설치로는 안 풀린다.
// Codex 를 쓰지 않는 환경(~/.codex 와 ~/.agents/skills 가 둘 다 없음)은 Codex 를 보지 않는다.
// Codex 정책 공백으로 설치기가 일부러 뺀 Skill 은 누락이 아니다.
export function coreSkillExposure({ repoRoot = DEFAULT_REPO_ROOT, ...options } = {}) {
  const dirs = runtimeDirs(options);
  const skills = coreIdsOf(discoverSkills(repoRoot)).filter((c) => c.present).map((c) => c.skill);
  const inspect = (label, root, wanted) => {
    const unreachable = wanted.map((s) => s.name).filter((id) => !fs.existsSync(path.join(root, id, "SKILL.md")));
    return {
      label,
      missing: unreachable.filter((id) => !entryExists(path.join(root, id))),
      blocked: unreachable.filter((id) => entryExists(path.join(root, id))),
    };
  };
  const result = [inspect("Claude ~/.claude/skills", path.join(dirs.claude, "skills"), skills)];
  const codexRoot = path.join(dirs.agent, "skills");
  if (fs.existsSync(dirs.codex) || fs.existsSync(codexRoot)) {
    result.push(inspect("Codex ~/.agents/skills", codexRoot, skills.filter((s) => !codexPolicyGap(s.dir))));
  }
  return result;
}

function describe(exposure, key) {
  return exposure
    .filter((r) => r[key].length > 0)
    .map((r) => `${r.label} ${r[key].length}개(${r[key].slice(0, 4).join(", ")}${r[key].length > 4 ? " …" : ""})`)
    .join(", ");
}

// 필수인데 이 체크아웃에 원본이 없는 ID. 설치로는 풀리지 않으므로 링크 누락과 따로 알린다.
function missingCoreSources({ repoRoot = DEFAULT_REPO_ROOT } = {}) {
  return coreIdsOf(discoverSkills(repoRoot)).filter((c) => !c.present).map((c) => c.id);
}

export function coreSkillNotice(options = {}) {
  try {
    const noSource = missingCoreSources(options);
    const exposure = coreSkillExposure(options);
    const missing = describe(exposure, "missing");
    const blocked = describe(exposure, "blocked");
    const parts = [];
    if (noSource.length > 0) parts.push(`oh-my-ai 체크아웃에 Core Skill 원본이 없습니다: ${noSource.length}개(${noSource.slice(0, 4).join(", ")}${noSource.length > 4 ? " …" : ""}). 그 저장소에서 git status -- skills 로 확인하고 직접 되돌리세요(자동 복구 없음).`);
    if (missing) parts.push(`Core Skill이 없습니다: ${missing}. setup.sh --install-shared 를 실행하세요.`);
    if (blocked) parts.push(`같은 이름의 기존 항목이 Core Skill을 막고 있습니다: ${blocked}. setup.sh --doctor 로 확인하고 직접 정리하세요(자동으로 덮어쓰지 않음).`);
    return parts.length > 0 ? `[oh-my-ai] ${parts.join(" ")}` : "";
  } catch {
    return "";
  }
}
