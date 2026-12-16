import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { analyzeRouting, classifyKeywordMatches, patternHit } from "./routing-clauses.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..");

export const FAIL_OPEN_WARNING = "Skill routing unavailable; generic Work-start output generated.";

export function loadSkillIndexWithStatus(indexPath = defaultSkillIndexPath()) {
  let parsed;

  try {
    parsed = JSON.parse(fs.readFileSync(indexPath, "utf8"));
  } catch {
    return unavailable("broken_index");
  }

  if (!parsed || !Array.isArray(parsed.skills)) {
    return unavailable("broken_index");
  }

  const skills = [];
  const warnings = [];

  for (const [position, entry] of parsed.skills.entries()) {
    if (!hasRequiredMetadata(entry)) {
      warnings.push(
        `Skill index entry at position ${position} ignored: missing required name or routing metadata.`,
      );
      continue;
    }
    skills.push(entry);
  }

  if (parsed.skills.length > 0 && skills.length === 0) {
    return unavailable("missing_metadata", warnings);
  }

  return {
    status: "ok",
    errorCode: null,
    skills,
    warnings,
  };
}

export function matchSkillCandidatesWithStatus(normalizedInput, options = {}) {
  const indexResult = options.indexResult || loadSkillIndexWithStatus(options.indexPath);
  if (indexResult.status === "unavailable") {
    return routingUnavailable(indexResult.errorCode, indexResult.warnings);
  }

  try {
    const excluded = new Set(options.excludeSkillNames || []);
    const analysis = analyzeRouting(normalizedInput);
    const candidates = [];
    const diagnostics = [];
    let supportedTriggerCount = 0;
    let unsupportedTriggerCount = 0;

    for (const skill of indexResult.skills) {
      if (excluded.has(skill.name)) continue;

      const routing = skill.routing;
      const usesSpecAdvisory = skill.name === "spec-to-implementation";
      // 기존 두 스킬은 정확 일치 + 제한 패턴 규칙을 그대로 쓴다 (RPL-113 설계: 동작 불변).
      const legacyScoped = usesSpecAdvisory || skill.name === "engineering-communication-ko";
      const executable = routing.visibility !== "hidden" && routing.risk_level !== "high";
      const keywordTriggers = usesSpecAdvisory ? [] : routing.triggers.filter(trigger => trigger.kind === "keyword");
      const patternTriggers = executable
        ? routing.triggers.filter(trigger => trigger.kind === "pattern") : [];
      supportedTriggerCount += keywordTriggers.length + patternTriggers.length;
      unsupportedTriggerCount += routing.triggers.length - keywordTriggers.length - patternTriggers.length;

      if (!executable) continue;

      const keywordValues = keywordTriggers.flatMap(trigger => trigger.values);
      const patternValues = patternTriggers.flatMap(trigger => trigger.values);
      let affirmative;
      let negated;
      if (legacyScoped) {
        // Broad substrings override the F1 pattern's negation and inquiry guards.
        // Keep explicit shorthand as exact input, and use the existing bounded pattern.
        const input = analysis.cleaned.trim();
        affirmative = keywordValues.filter(value => input === value.toLowerCase().trim());
        for (const pattern of patternValues) {
          if (normalizedInput.length <= 2000 && patternHit(input, [pattern])) affirmative.push("pattern");
        }
        negated = [];
      } else {
        const keywordHits = classifyKeywordMatches(analysis, keywordValues);
        affirmative = [...keywordHits.affirmative];
        negated = [...keywordHits.negated];
        // 패턴은 명시 절과 부정 절에 각각 적용한다. 부정 절에만 맞으면 실행 후보가 아니다.
        for (const pattern of patternValues) {
          if (patternHit(analysis.affText, [pattern])) affirmative.push("pattern");
          if (patternHit(analysis.negText, [pattern])) negated.push("pattern");
        }
      }

      const isNegated = negated.length > 0;
      const isAmbiguous = isNegated && affirmative.length > 0;
      // 스킬 이름만 언급한 메타 질문은 실행 요청이 아니다.
      const isMentionOnly = !isNegated && analysis.metaQuestion && affirmative.length > 0;

      if (isNegated || isAmbiguous || isMentionOnly) {
        diagnostics.push({
          name: skill.name,
          path: skill.path,
          negated: isNegated,
          ambiguous: isAmbiguous,
          mentioned: isMentionOnly,
        });
      }
      if (affirmative.length > 0 && !isNegated && !isMentionOnly) {
        candidates.push({
          name: skill.name,
          path: skill.path,
          matched: affirmative,
          score: affirmative.length,
        });
      }
    }

    if (supportedTriggerCount === 0 && unsupportedTriggerCount > 0) {
      return routingUnavailable("unsupported_trigger", indexResult.warnings);
    }

    candidates.sort(compareCandidates);
    const status = candidateStatus(candidates);
    const limit = Number.isInteger(options.limit) ? options.limit : candidates.length;

    return {
      status,
      errorCode: null,
      candidates: candidates.slice(0, limit),
      diagnostics,
      warnings: [...indexResult.warnings],
    };
  } catch {
    return routingUnavailable("consumer_error", indexResult.warnings);
  }
}

function defaultSkillIndexPath() {
  return process.env.OH_MY_AI_SKILL_INDEX || path.join(repoRoot, "skills", "skill-index.json");
}

function hasRequiredMetadata(entry) {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return false;
  if (typeof entry.name !== "string" || entry.name.trim() === "") return false;

  const routing = entry.routing;
  if (!routing || typeof routing !== "object" || Array.isArray(routing)) return false;
  if (typeof routing.visibility !== "string" || typeof routing.risk_level !== "string") return false;
  if (!Array.isArray(routing.task_types) || !Array.isArray(routing.triggers)) return false;
  if (routing.triggers.length === 0) return false;

  return routing.triggers.every(trigger => (
    trigger
    && typeof trigger === "object"
    && !Array.isArray(trigger)
    && typeof trigger.kind === "string"
    && Array.isArray(trigger.values)
    && trigger.values.length > 0
    && trigger.values.every(value => typeof value === "string" && value.length > 0)
  ));
}

function compareCandidates(a, b) {
  if (a.score !== b.score) return b.score - a.score;
  if (a.name !== b.name) return a.name.localeCompare(b.name);
  return String(a.path || "").localeCompare(String(b.path || ""));
}

function candidateStatus(candidates) {
  if (candidates.length === 0) return "no_match";
  if (candidates.length === 1) return "matched";
  if (candidates[0].score === candidates[1].score) return "ambiguous";
  return "multiple_candidates";
}

function unavailable(errorCode, warnings = []) {
  return {
    status: "unavailable",
    errorCode,
    skills: [],
    warnings: withFailOpenWarning(warnings),
  };
}

function routingUnavailable(errorCode, warnings = []) {
  return {
    status: "unavailable",
    errorCode,
    candidates: [],
    warnings: withFailOpenWarning(warnings),
  };
}

function withFailOpenWarning(warnings) {
  return [...warnings.filter(warning => warning !== FAIL_OPEN_WARNING), FAIL_OPEN_WARNING];
}
