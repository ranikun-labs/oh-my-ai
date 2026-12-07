// RPL-205: Claude 새 세션에서 Core Skill이 ~/.claude/skills 로 노출되는지 읽기 전용으로 확인한다.
// SessionStart 안내용이며 실패해도 세션을 막지 않는다(fail-open).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { discoverSkills, coreIdsOf, DEFAULT_REPO_ROOT } from "./skill-discovery.mjs";

export function missingCoreSkills({ repoRoot = DEFAULT_REPO_ROOT, claudeDir } = {}) {
  const root = path.join(claudeDir || path.join(os.homedir(), ".claude"), "skills");
  const ids = coreIdsOf(discoverSkills(repoRoot)).filter((c) => c.present).map((c) => c.id);
  return ids.filter((id) => !fs.existsSync(path.join(root, id, "SKILL.md")));
}

export function coreSkillNotice(options = {}) {
  try {
    const missing = missingCoreSkills(options);
    if (missing.length === 0) return "";
    return `[oh-my-ai] Core Skill ${missing.length}개가 ~/.claude/skills 에 없습니다(${missing.slice(0, 4).join(", ")}${missing.length > 4 ? " …" : ""}). setup.sh --install-shared 를 실행하세요.`;
  } catch {
    return "";
  }
}
