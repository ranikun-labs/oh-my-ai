#!/usr/bin/env node

import assert from "node:assert/strict";
import * as f4Lib from "./lib/f4-execution-capability.mjs";
import {
  EXECUTION_CAPABILITIES,
  MAX_FUTURE_CLOCK_SKEW_MS,
  MAX_OBSERVATION_AGE_MS,
  assessCheckpointResume,
  decideRetry,
  planRunnerRouting,
  preflightExecution,
} from "./lib/f4-execution-capability.mjs";

const PASS = [];
const NO_CLAIM_NO_DISPATCH = Object.freeze({
  claim_status: "NOT_ACQUIRED",
  dispatch_status: "NOT_RUN",
});

const SCOPE_BY_CAPABILITY = {
  git: { operation: "read", resource: "repo:ranikun-labs/oh-my-ai" },
  git_proxy: { operation: "connect", resource: "github:ranikun-labs/oh-my-ai" },
  jvm: { operation: "run-build", resource: "repo:finance-harness-be" },
  socket: { operation: "connect", resource: "service:carelog/socket" },
  github_api: { operation: "read", resource: "repo:ranikun-labs/oh-my-ai" },
  actions: { operation: "read-workflow", resource: "repo:ranikun-labs/oh-my-ai/actions" },
  cross_repo: { operation: "read", resource: "workspace:oh-my-ai+finance-harness" },
  private_repo_checkout: { operation: "checkout", resource: "repo:synthetic/private-repo" },
  artifact_handoff: { operation: "publish-and-fetch", resource: "artifact:f4-candidate" },
  e2e: { operation: "run", resource: "environment:synthetic-e2e" },
};

function pass(id, label) {
  PASS.push(id);
  process.stdout.write("passed: " + id + " " + label + "\n");
}

function task(id, capabilities, approval = true) {
  return {
    task_id: id,
    scope_ref: "scope:" + id,
    requirements: {
      capabilities,
      approval_required: true,
      capability_scopes: Object.fromEntries(capabilities.map(capability => [
        capability,
        { ...SCOPE_BY_CAPABILITY[capability] },
      ])),
    },
    authorization: approval
      ? {
        status: "approved",
        verified: true,
        evidence_ref: "synthetic-approval:" + id,
        scope_ref: "scope:" + id,
      }
      : {
        status: "pending",
        verified: false,
        evidence_ref: "",
        scope_ref: "scope:" + id,
      },
  };
}

function observation(
  providerId,
  fingerprint,
  currentTask,
  capability,
  status = "available",
  observedAt = new Date().toISOString(),
  runtimeId = providerId,
) {
  const scope = currentTask.requirements.capability_scopes[capability];
  return {
    status,
    verified: true,
    evidence_ref: "synthetic-probe:" + providerId + ":" + capability,
    observed_at: observedAt,
    provider_id: providerId,
    runtime_id: runtimeId,
    environment_fingerprint: fingerprint,
    capability,
    task_id: currentTask.task_id,
    scope_ref: currentTask.scope_ref,
    operation: scope.operation,
    resource: scope.resource,
    reason: status === "unavailable" ? "synthetic unavailable fixture" : "",
  };
}

function environment(providerId, fingerprint, capabilities, currentTask, runtimeId = providerId) {
  const records = {};
  for (const capability of capabilities) {
    records[capability] = observation(
      providerId,
      fingerprint,
      currentTask,
      capability,
      "available",
      new Date().toISOString(),
      runtimeId,
    );
  }
  return {
    provider_id: providerId,
    fingerprint,
    runtime_id: runtimeId,
    capabilities: records,
  };
}

function setUnavailable(env, capability) {
  env.capabilities[capability] = {
    ...env.capabilities[capability],
    status: "unavailable",
    reason: "synthetic unavailable fixture",
  };
  return env;
}

const syntheticVerifiers = {
  verifyApproval(approval, currentTask) {
    return approval.verified === true
      && approval.scope_ref === currentTask.scope_ref
      && approval.evidence_ref === "synthetic-approval:" + currentTask.task_id;
  },
  verifyCapabilityEvidence(evidence, context) {
    const observedAt = Date.parse(evidence.observed_at);
    const checkedAt = Date.parse(context.checked_at);
    return evidence.provider_id === context.provider_id
      && evidence.runtime_id === context.runtime_id
      && evidence.evidence_ref === "synthetic-probe:"
        + context.provider_id
        + ":"
        + context.capability
      && evidence.capability === context.capability
      && evidence.task_id === context.task_id
      && evidence.scope_ref === context.scope_ref
      && evidence.operation === context.requested_scope.operation
      && evidence.resource === context.requested_scope.resource
      && evidence.environment_fingerprint === context.environment_fingerprint
      && context.max_observation_age_ms === MAX_OBSERVATION_AGE_MS
      && context.max_future_clock_skew_ms === MAX_FUTURE_CLOCK_SKEW_MS
      && Number.isFinite(checkedAt)
      && checkedAt - observedAt <= context.max_observation_age_ms
      && observedAt - checkedAt <= context.max_future_clock_skew_ms;
  },
};

const expectedRequirements = [
  "git",
  "jvm",
  "socket",
  "github_api",
  "actions",
  "cross_repo",
  "artifact_handoff",
  "e2e",
];
for (const requirement of expectedRequirements) {
  assert.ok(EXECUTION_CAPABILITIES.includes(requirement), "missing capability " + requirement);
}
assert.equal(EXECUTION_CAPABILITIES.includes("approval"), false);
pass("FX-F4-CAPABILITY-TAXONOMY", "기술 Capability와 Approval gate를 분리");

const blockers = [
  {
    id: "FX-F4-FINANCE-JVM",
    blocked: "jvm",
    capabilities: ["git", "jvm"],
    fingerprint: "finance-jvm-unavailable-v1",
  },
  {
    id: "FX-F4-CARELOG-SOCKET",
    blocked: "socket",
    capabilities: ["git", "socket"],
    fingerprint: "carelog-socket-unavailable-v1",
  },
  {
    id: "FX-F4-GIT-PROXY",
    blocked: "git_proxy",
    capabilities: ["git", "git_proxy", "github_api"],
    fingerprint: "git-proxy-unavailable-v1",
  },
  {
    id: "FX-F4-ARTIFACT-HANDOFF",
    blocked: "artifact_handoff",
    capabilities: ["git", "artifact_handoff"],
    fingerprint: "artifact-handoff-unavailable-v1",
  },
  {
    id: "FX-F4-PRIVATE-REPO-CHECKOUT",
    blocked: "private_repo_checkout",
    capabilities: ["git", "github_api", "cross_repo", "private_repo_checkout"],
    fingerprint: "private-repo-checkout-unavailable-v1",
  },
  {
    id: "FX-F4-ACTUAL-E2E-NOT-READY",
    blocked: "e2e",
    capabilities: ["git", "github_api", "actions", "e2e"],
    fingerprint: "e2e-runtime-not-ready-v1",
  },
];

for (const scenario of blockers) {
  const providerId = "synthetic:" + scenario.id;
  const scenarioTask = task(scenario.id, scenario.capabilities);
  const env = setUnavailable(
    environment(providerId, scenario.fingerprint, scenario.capabilities, scenarioTask),
    scenario.blocked,
  );
  const checked = preflightExecution(
    scenarioTask,
    env,
    syntheticVerifiers,
  );
  assert.equal(checked.status, "BLOCKED", scenario.id);
  assert.equal(checked.code, "ENVIRONMENT_BLOCKED", scenario.id);
  assert.ok(checked.blockers.some(item => item.capability === scenario.blocked), scenario.id);
  assert.equal(checked.dispatch_status, "NOT_RUN", scenario.id);

  const routed = planRunnerRouting(scenarioTask, [
    { id: env.runtime_id, environment: env },
  ], syntheticVerifiers);
  assert.equal(routed.status, "BLOCKED", scenario.id);
  assert.equal(routed.code, "NO_COMPATIBLE_RUNNER", scenario.id);
  assert.equal(routed.runner_id, null, scenario.id);
  assert.equal(routed.dispatch_status, "NOT_RUN", scenario.id);

  const sameEnvironment = decideRetry({
    attempt_boundary: NO_CLAIM_NO_DISPATCH,
    failure: {
      class: "environment",
      failure_fingerprint: scenario.id + ":" + scenario.blocked,
      environment_fingerprint: scenario.fingerprint,
    },
    candidate: { environment_fingerprint: scenario.fingerprint },
  });
  assert.equal(sameEnvironment.retry_allowed, false, scenario.id);
  assert.equal(sameEnvironment.code, "SAME_ENVIRONMENT_BLOCKER", scenario.id);
  pass(scenario.id, scenario.blocked + " 차단, 경로 선택·동일 환경 재시도 없음");
}

const unapproved = task("FX-F4-APPROVAL-PENDING", ["git"], false);
const approvalEnv = environment(
  "approval-provider",
  "approval-env-v1",
  ["git"],
  unapproved,
);
const approvalResult = preflightExecution(unapproved, approvalEnv);
assert.equal(approvalResult.status, "BLOCKED");
assert.equal(approvalResult.code, "APPROVAL_BLOCKED");
assert.deepEqual(approvalResult.blockers, []);
assert.equal(approvalResult.dispatch_status, "NOT_RUN");
pass("FX-F4-APPROVAL-GATE", "미승인 scope는 기술 Capability 장애와 별도로 차단");

const approvedTask = task("FX-F4-APPROVAL-UNVERIFIED", ["git"]);
const noApprovalVerifier = preflightExecution(approvedTask, approvalEnv, {
  verifyCapabilityEvidence: syntheticVerifiers.verifyCapabilityEvidence,
});
assert.equal(noApprovalVerifier.status, "BLOCKED");
assert.equal(noApprovalVerifier.code, "APPROVAL_BLOCKED");
assert.match(noApprovalVerifier.reasons[0], /trusted approval verifier/);

const mismatchedApprovalTask = task("FX-F4-APPROVAL-SCOPE-MISMATCH", ["git"]);
mismatchedApprovalTask.authorization.scope_ref = "different-scope";
const mismatchedApproval = preflightExecution(
  mismatchedApprovalTask,
  approvalEnv,
  syntheticVerifiers,
);
assert.equal(mismatchedApproval.code, "APPROVAL_BLOCKED");
pass("FX-F4-APPROVAL-EVIDENCE", "검증자 부재와 다른 Scope 승인을 차단");

const missingObservationTask = task("FX-F4-MISSING-OBSERVATION", ["git", "jvm"]);
const missingObservation = preflightExecution(
  missingObservationTask,
  environment(
    "missing-provider",
    "missing-jvm-env-v1",
    ["git"],
    missingObservationTask,
  ),
  syntheticVerifiers,
);
assert.equal(missingObservation.code, "ENVIRONMENT_BLOCKED");
assert.equal(missingObservation.blockers[0].code, "CAPABILITY_UNKNOWN");
pass("FX-F4-MISSING-OBSERVATION", "관측이 없으면 unknown으로 fail closed");

const invalidEvidenceTask = task("FX-F4-INVALID-EVIDENCE", ["git"]);
const wrongProvider = environment(
  "provider-a",
  "wrong-provider-v1",
  ["git"],
  invalidEvidenceTask,
);
wrongProvider.capabilities.git.provider_id = "provider-b";
const invalidEvidence = preflightExecution(
  invalidEvidenceTask,
  wrongProvider,
  syntheticVerifiers,
);
assert.equal(invalidEvidence.status, "BLOCKED");
assert.equal(invalidEvidence.blockers[0].code, "CAPABILITY_EVIDENCE_INVALID");
pass("FX-F4-EVIDENCE-PROVENANCE", "다른 Provider의 관측 증거를 거부");

const replayTask = task("FX-F4-ENVIRONMENT-REPLAY", ["git"]);
const replayEnvironment = environment(
  "replay-provider",
  "observed-in-old-environment",
  ["git"],
  replayTask,
);
replayEnvironment.fingerprint = "current-environment";
const replayedEvidence = preflightExecution(
  replayTask,
  replayEnvironment,
  syntheticVerifiers,
);
assert.equal(replayedEvidence.status, "BLOCKED");
assert.equal(replayedEvidence.blockers[0].code, "CAPABILITY_ENVIRONMENT_MISMATCH");

const staleTask = task("FX-F4-STALE-OBSERVATION", ["git"]);
const staleEnvironment = environment(
  "stale-provider",
  "stale-environment-v1",
  ["git"],
  staleTask,
);
staleEnvironment.capabilities.git.observed_at = new Date(
  Date.now() - MAX_OBSERVATION_AGE_MS - 1000,
).toISOString();
const staleEvidence = preflightExecution(staleTask, staleEnvironment, syntheticVerifiers);
assert.equal(staleEvidence.status, "BLOCKED");
assert.equal(staleEvidence.blockers[0].code, "CAPABILITY_OBSERVATION_STALE");

const futureTask = task("FX-F4-FUTURE-OBSERVATION", ["git"]);
const futureEnvironment = environment(
  "future-provider",
  "future-environment-v1",
  ["git"],
  futureTask,
);
futureEnvironment.capabilities.git.observed_at = new Date(
  Date.now() + MAX_FUTURE_CLOCK_SKEW_MS + 1000,
).toISOString();
const futureEvidence = preflightExecution(futureTask, futureEnvironment, syntheticVerifiers);
assert.equal(futureEvidence.status, "BLOCKED");
assert.equal(futureEvidence.blockers[0].code, "CAPABILITY_OBSERVATION_FUTURE");
pass("FX-F4-ENVIRONMENT-FRESHNESS", "오래된 관측과 다른 환경의 재사용 및 미래 시각 관측을 차단");

const readTask = task("FX-F4-RESOURCE-SCOPE", ["github_api"]);
const readEnvironment = environment(
  "scope-provider",
  "scope-environment-v1",
  ["github_api"],
  readTask,
);
const writeOtherRepoTask = task("FX-F4-RESOURCE-SCOPE", ["github_api"]);
writeOtherRepoTask.requirements.capability_scopes.github_api = {
  operation: "write",
  resource: "repo:example/other",
};
const wrongScopeEvidence = preflightExecution(
  writeOtherRepoTask,
  readEnvironment,
  syntheticVerifiers,
);
assert.equal(wrongScopeEvidence.status, "BLOCKED");
assert.equal(wrongScopeEvidence.blockers[0].code, "CAPABILITY_SCOPE_MISMATCH");

const wrongTask = task("FX-F4-RESOURCE-SCOPE-OTHER-TASK", ["github_api"]);
wrongTask.scope_ref = readTask.scope_ref;
wrongTask.authorization.scope_ref = readTask.scope_ref;
wrongTask.authorization.evidence_ref = "synthetic-approval:" + wrongTask.task_id;
const wrongTaskEvidence = preflightExecution(wrongTask, readEnvironment, syntheticVerifiers);
assert.equal(wrongTaskEvidence.status, "BLOCKED");
assert.equal(wrongTaskEvidence.blockers[0].code, "CAPABILITY_SCOPE_MISMATCH");
pass("FX-F4-TASK-OPERATION-RESOURCE-BINDING", "GitHub read/repo A 증거를 write/repo B나 다른 Task에 재사용하지 않음");

const incompleteScopeTask = task("FX-F4-INCOMPLETE-SCOPE", ["git"]);
incompleteScopeTask.requirements.capability_scopes.git.resource = "*";
const incompleteScope = preflightExecution(
  incompleteScopeTask,
  environment("scope-validation-provider", "scope-validation-v1", ["git"], incompleteScopeTask),
  syntheticVerifiers,
);
assert.equal(incompleteScope.status, "BLOCKED");
assert.equal(incompleteScope.code, "PREFLIGHT_INVALID");
pass("FX-F4-REQUIREMENT-SCOPE-VALIDATION", "와일드카드 operation/resource scope를 거부");

for (const [id, field, value] of [
  ["FX-F4-SCOPE-RESOURCE-TYPE-WILDCARD", "resource", "repo:*"],
  ["FX-F4-SCOPE-RESOURCE-PATH-WILDCARD", "resource", "repo:org/*"],
  ["FX-F4-SCOPE-OPERATION-GLOB", "operation", "read:*"],
]) {
  const scopedTask = task(id, ["git"]);
  scopedTask.requirements.capability_scopes.git[field] = value;
  const scopedEnvironment = environment(
    "synthetic:" + id,
    id + "-environment",
    ["git"],
    scopedTask,
  );
  let verifierCalls = 0;
  const rejected = preflightExecution(scopedTask, scopedEnvironment, {
    verifyApproval() {
      verifierCalls += 1;
      return true;
    },
    verifyCapabilityEvidence() {
      verifierCalls += 1;
      return true;
    },
  });
  assert.equal(rejected.status, "BLOCKED", id);
  assert.equal(rejected.code, "PREFLIGHT_INVALID", id);
  assert.equal(verifierCalls, 0, id);
}
pass("FX-F4-SCOPE-CANONICAL-GRAMMAR", "repo:*·repo:org/*·read:*를 verifier 호출 전에 거부");

for (const operation of [
  "all",
  "any",
  "unknown",
  "unspecified",
  "read-all",
  "none",
  "default",
  "wildcard",
  "unknown-run",
]) {
  const id = "FX-F4-RESERVED-OPERATION-" + operation;
  const reservedTask = task(id, ["git"]);
  reservedTask.requirements.capability_scopes.git.operation = operation;
  const reservedEnvironment = environment(
    "synthetic:" + id,
    id + "-environment",
    ["git"],
    reservedTask,
  );
  let verifierCalls = 0;
  const rejected = preflightExecution(reservedTask, reservedEnvironment, {
    verifyApproval() {
      verifierCalls += 1;
      return true;
    },
    verifyCapabilityEvidence() {
      verifierCalls += 1;
      return true;
    },
  });
  assert.equal(rejected.status, "BLOCKED", operation);
  assert.equal(rejected.code, "PREFLIGHT_INVALID", operation);
  assert.equal(verifierCalls, 0, operation);
}
pass("FX-F4-RESERVED-OPERATION-TOKENS", "all/any/unknown/unspecified 및 숨은 reserved segment를 verifier 호출 전에 거부");

const noCapabilityTask = task("FX-F4-CAPABILITY-UNVERIFIED", ["git"]);
const noCapabilityVerifier = preflightExecution(
  noCapabilityTask,
  environment(
    "unverified-provider",
    "unverified-env-v1",
    ["git"],
    noCapabilityTask,
  ),
  { verifyApproval: syntheticVerifiers.verifyApproval },
);
assert.equal(noCapabilityVerifier.status, "BLOCKED");
assert.equal(noCapabilityVerifier.blockers[0].code, "CAPABILITY_EVIDENCE_UNVERIFIED");
pass("FX-F4-CAPABILITY-VERIFIER", "Capability verifier 없이는 READY를 만들지 않음");

const fullCapabilityTask = task("FX-F4-ALL-CAPABILITIES", [
  "git",
  "git_proxy",
  "jvm",
  "socket",
  "github_api",
  "actions",
  "cross_repo",
  "private_repo_checkout",
  "artifact_handoff",
  "e2e",
]);
const fullCapabilityEnvironment = environment(
  "synthetic-all-capabilities",
  "all-capabilities-ready-v1",
  fullCapabilityTask.requirements.capabilities,
  fullCapabilityTask,
);
const allCapabilities = preflightExecution(
  fullCapabilityTask,
  fullCapabilityEnvironment,
  syntheticVerifiers,
);
assert.equal(allCapabilities.status, "READY");
assert.deepEqual(
  allCapabilities.verified_capabilities,
  fullCapabilityTask.requirements.capabilities,
);
pass("FX-F4-ALL-CAPABILITIES", "모든 기술 요구를 검증 대상으로 지원");

const routeTask = task("FX-F4-ROUTE-PLAN", ["git", "jvm"]);
const incompatible = setUnavailable(
  environment("runner-one", "runner-one-no-jvm-v1", ["git", "jvm"], routeTask),
  "jvm",
);
const compatible = environment("runner-two", "runner-two-ready-v1", ["git", "jvm"], routeTask);
const route = planRunnerRouting(routeTask, [
  { id: "runner-one", priority: 20, environment: incompatible },
  { id: "runner-two", priority: 1, environment: compatible },
], syntheticVerifiers);
assert.equal(route.status, "ROUTE_PLANNED");
assert.equal(route.runner_id, "runner-two");
assert.equal(route.dispatch_status, "NOT_RUN");
assert.equal(route.runtime_adapter, "NOT_INVOKED");
assert.ok(route.runner_evaluations.some(item => item.runner_id === "runner-one"
  && item.preflight.code === "ENVIRONMENT_BLOCKED"));
pass("FX-F4-ROUTING-PLAN", "검증된 Capability가 맞는 Runner 후보만 계획하고 dispatch는 미실행");

let crossRuntimeVerifierCalls = 0;
const claudeEnvironment = environment(
  "shared-synthetic-provider",
  "claude-runtime-environment-v1",
  ["git", "jvm"],
  routeTask,
  "claude",
);
const crossRuntimeRoute = planRunnerRouting(routeTask, [
  { id: "codex", environment: claudeEnvironment },
], {
  ...syntheticVerifiers,
  verifyCapabilityEvidence(evidence, context) {
    crossRuntimeVerifierCalls += 1;
    return syntheticVerifiers.verifyCapabilityEvidence(evidence, context);
  },
});
assert.equal(crossRuntimeRoute.status, "BLOCKED");
assert.equal(crossRuntimeRoute.code, "NO_COMPATIBLE_RUNNER");
assert.equal(crossRuntimeRoute.runner_id, null);
assert.equal(crossRuntimeRoute.dispatch_status, "NOT_RUN");
assert.equal(crossRuntimeRoute.runner_evaluations[0].preflight.code, "ENVIRONMENT_RUNTIME_MISMATCH");
assert.equal(crossRuntimeVerifierCalls, 0);
pass("FX-F4-RUNTIME-BINDING", "Codex Runner를 Claude 환경으로 교차 결합할 수 없음");

const sameEnvironmentRetry = decideRetry({
  attempt_boundary: NO_CLAIM_NO_DISPATCH,
  failure: {
    class: "environment",
    failure_fingerprint: "socket-timeout",
    environment_fingerprint: "carelog-env-a",
  },
  candidate: { environment_fingerprint: "carelog-env-a" },
});
assert.equal(sameEnvironmentRetry.retry_allowed, false);

const changedEnvironmentRetry = decideRetry({
  attempt_boundary: NO_CLAIM_NO_DISPATCH,
  failure: {
    class: "environment",
    failure_fingerprint: "socket-timeout",
    environment_fingerprint: "carelog-env-a",
  },
  candidate: { environment_fingerprint: "carelog-env-b" },
});
assert.equal(changedEnvironmentRetry.retry_allowed, true);
assert.equal(changedEnvironmentRetry.code, "ENVIRONMENT_CHANGED");

const environmentRetryLimit = decideRetry({
  attempt_boundary: NO_CLAIM_NO_DISPATCH,
  failure: {
    class: "environment",
    failure_fingerprint: "socket-timeout",
    environment_fingerprint: "carelog-env-b",
  },
  candidate: { environment_fingerprint: "carelog-env-c" },
  previous_failures: [{
    class: "environment",
    failure_fingerprint: "socket-timeout",
    environment_fingerprint: "carelog-env-a",
  }],
});
assert.equal(environmentRetryLimit.retry_allowed, false);
assert.equal(environmentRetryLimit.code, "ENVIRONMENT_RETRY_LIMIT");
pass("FX-F4-FAIL-FAST-ENVIRONMENT", "환경 장애는 환경 fingerprint가 달라진 경우에만 1회 재평가");

const codeFailure = {
  class: "code",
  failure_fingerprint: "test-failure:assertion-17",
  tree_sha: "a".repeat(40),
};
const sameCodeTree = decideRetry({
  attempt_boundary: NO_CLAIM_NO_DISPATCH,
  failure: codeFailure,
  candidate: { tree_sha: codeFailure.tree_sha, environment_fingerprint: "env-changed" },
});
assert.equal(sameCodeTree.retry_allowed, false);
assert.equal(sameCodeTree.code, "SAME_CODE_TREE");

const changedCodeTree = decideRetry({
  attempt_boundary: NO_CLAIM_NO_DISPATCH,
  failure: codeFailure,
  candidate: { tree_sha: "b".repeat(40), environment_fingerprint: "env-same" },
});
assert.equal(changedCodeTree.retry_allowed, true);
assert.equal(changedCodeTree.code, "CODE_CHANGED");

const codeRetryLimit = decideRetry({
  attempt_boundary: NO_CLAIM_NO_DISPATCH,
  failure: { ...codeFailure, tree_sha: "b".repeat(40) },
  candidate: { tree_sha: "c".repeat(40) },
  previous_failures: [codeFailure],
});
assert.equal(codeRetryLimit.retry_allowed, false);
// RPL-262: 2회 동일 지문은 승격 후보 판정이며, 식별자(task_id·attempt_id)가 없으면 승격 없이 중단한다.
assert.equal(codeRetryLimit.code, "ESCALATION_HISTORY_UNVERIFIED");
pass("FX-F4-FAIL-FAST-CODE", "코드 실패와 환경 차단을 분리하고 변경 tree에서만 1회 재평가");

const retryAfterClaim = decideRetry({
  attempt_boundary: { claim_status: "ACQUIRED", dispatch_status: "NOT_RUN" },
  failure: codeFailure,
  candidate: { tree_sha: "d".repeat(40) },
});
assert.equal(retryAfterClaim.status, "STOP");
assert.equal(retryAfterClaim.code, "RETRY_BOUNDARY_UNSAFE");
assert.equal(retryAfterClaim.retry_allowed, false);

const retryAfterUnknownDispatch = decideRetry({
  attempt_boundary: { claim_status: "ACQUIRED", dispatch_status: "UNKNOWN" },
  failure: { ...codeFailure, tree_sha: "b".repeat(40) },
  candidate: { tree_sha: "d".repeat(40) },
});
assert.equal(retryAfterUnknownDispatch.status, "STOP");
assert.equal(retryAfterUnknownDispatch.code, "RETRY_BOUNDARY_UNSAFE");
assert.equal(retryAfterUnknownDispatch.retry_allowed, false);

const retryWithoutBoundary = decideRetry({
  failure: codeFailure,
  candidate: { tree_sha: "d".repeat(40) },
});
assert.equal(retryWithoutBoundary.status, "STOP");
assert.equal(retryWithoutBoundary.code, "RETRY_BOUNDARY_UNSAFE");
assert.equal(retryWithoutBoundary.retry_allowed, false);
pass("FX-F4-RETRY-CLAIM-BOUNDARY", "Claim 또는 불명확한 Dispatch 이후 자동 재시도를 fail-closed");

const checkpoint = {
  status: "interrupted",
  repo: "ranikun-labs/oh-my-ai",
  sha: "1".repeat(40),
  tree_sha: "2".repeat(40),
  environment_fingerprint: "checkpoint-env-v1",
  next_step: "continue bounded test review",
  test_evidence: {
    status: "passed",
    evidence_ref: "synthetic-test-run:123",
    repo: "ranikun-labs/oh-my-ai",
    plan_id: "f4-capability-fixtures",
    plan_digest: "3".repeat(64),
    sha: "1".repeat(40),
    tree_sha: "2".repeat(40),
    environment_fingerprint: "checkpoint-env-v1",
  },
};
const current = {
  repo: checkpoint.repo,
  sha: checkpoint.sha,
  tree_sha: checkpoint.tree_sha,
  environment_fingerprint: checkpoint.environment_fingerprint,
  test_plan: {
    id: "f4-capability-fixtures",
    digest: "3".repeat(64),
  },
};
const trustedFixtureVerifier = (evidence, expected) => (
  evidence.evidence_ref === "synthetic-test-run:123"
    && evidence.repo === expected.repo
    && evidence.repo === "ranikun-labs/oh-my-ai"
    && evidence.sha === expected.sha
    && evidence.tree_sha === expected.tree_sha
    && evidence.environment_fingerprint === expected.environment_fingerprint
    && evidence.plan_id === expected.test_plan.id
    && evidence.plan_digest === expected.test_plan.digest
);
const reusable = assessCheckpointResume(checkpoint, current, trustedFixtureVerifier);
assert.equal(reusable.status, "RESUME_ELIGIBLE");
assert.equal(reusable.resume_status, "ELIGIBLE_ONLY");
assert.equal(reusable.execution_status, "NOT_RUN");
assert.equal(reusable.reused_test_evidence_ref, "synthetic-test-run:123");
pass("FX-F4-CHECKPOINT-EXACT-MATCH", "SHA·Tree·환경·테스트 계획 증거 일치 시 증거만 재사용 후보");

const differentRepoEvidence = assessCheckpointResume({
  ...checkpoint,
  test_evidence: {
    ...checkpoint.test_evidence,
    repo: "example/other-repo",
  },
}, current, trustedFixtureVerifier);
assert.equal(differentRepoEvidence.status, "BLOCKED");
assert.ok(differentRepoEvidence.blockers.some(
  item => item.code === "TEST_REPOSITORY_MISMATCH",
));

const staleSha = assessCheckpointResume(
  checkpoint,
  { ...current, sha: "4".repeat(40) },
  trustedFixtureVerifier,
);
assert.equal(staleSha.status, "BLOCKED");
assert.ok(staleSha.blockers.some(item => item.code === "SHA_CHANGED"));

const staleTree = assessCheckpointResume(
  checkpoint,
  { ...current, tree_sha: "5".repeat(40) },
  trustedFixtureVerifier,
);
assert.ok(staleTree.blockers.some(item => item.code === "TREE_CHANGED"));

const changedEnvironment = assessCheckpointResume(
  checkpoint,
  { ...current, environment_fingerprint: "checkpoint-env-v2" },
  trustedFixtureVerifier,
);
assert.ok(changedEnvironment.blockers.some(item => item.code === "ENVIRONMENT_CHANGED"));

const changedTestPlan = assessCheckpointResume(
  checkpoint,
  { ...current, test_plan: { id: "f4-capability-fixtures", digest: "6".repeat(64) } },
  trustedFixtureVerifier,
);
assert.ok(changedTestPlan.blockers.some(item => item.code === "TEST_PLAN_CHANGED"));

const untrustedEvidence = assessCheckpointResume(checkpoint, current);
assert.ok(untrustedEvidence.blockers.some(item => item.code === "TEST_EVIDENCE_UNVERIFIED"));

const failedTests = assessCheckpointResume({
  ...checkpoint,
  test_evidence: { ...checkpoint.test_evidence, status: "failed" },
}, current, trustedFixtureVerifier);
assert.ok(failedTests.blockers.some(item => item.code === "TESTS_NOT_PASS"));

const missingTests = assessCheckpointResume({
  ...checkpoint,
  test_evidence: null,
}, current, trustedFixtureVerifier);
assert.ok(missingTests.blockers.some(item => item.code === "TEST_EVIDENCE_MISSING"));

const completedCheckpoint = assessCheckpointResume({
  ...checkpoint,
  status: "completed",
}, current, trustedFixtureVerifier);
assert.ok(completedCheckpoint.blockers.some(item => item.code === "CHECKPOINT_STATE_INVALID"));
pass("FX-F4-CHECKPOINT-STALE-OR-UNTRUSTED", "불일치 SHA·Tree·환경·테스트 및 신뢰 검증 누락 거부");

const badTask = preflightExecution(
  {
    requirements: {
      capabilities: ["git", "made-up"],
      approval_required: false,
    },
  },
  approvalEnv,
);
assert.equal(badTask.status, "BLOCKED");
assert.equal(badTask.code, "PREFLIGHT_INVALID");
assert.equal(badTask.dispatch_status, "NOT_RUN");
pass("FX-F4-INVALID-TASK", "잘못된 capability 선언은 실행 경로 없이 차단");

// RPL-262 (PR #451 FIX): 같은 code 지문 2회 실패는 CRITICAL 승격 "후보"일 뿐이다.
// 승격 허용(escalation_allowed)은 등록·상위 1단계·작업당 미사용·인계 증거가 모두 확인될 때만 참이며,
// 등록 형식이 미구현인 이번 PR에서는 항상 false다. 각 MAJOR는 개별 check로 감싸 수정 전 FAIL을 개별 확인한다.
const FAILED = [];
function check(id, label, fn) {
  try {
    fn();
    pass(id, label);
  } catch (error) {
    FAILED.push(id);
    process.stdout.write("FAILED: " + id + " " + label + " :: " + String(error.message).split("\n")[0] + "\n");
  }
}

const ESC_TREE_A = "a".repeat(40);
const ESC_TREE_B = "b".repeat(40);
const ESC_TREE_C = "c".repeat(40);
const ESC_TREE_D = "d".repeat(40);
const ESC_TREE_E = "e".repeat(40);
const ESC_FP = "test-failure:escalation-1";
const ESC_FP_B = "test-failure:other-cause";
const TASK_A = "TASK-RPL262-A";
const TASK_B = "TASK-RPL262-B";
const VERIFIED_EMPTY_HISTORY = [];
const escCode = (attempt_id, extra = {}) => ({
  task_id: TASK_A,
  attempt_id,
  class: "code",
  failure_fingerprint: ESC_FP,
  tree_sha: ESC_TREE_A,
  ...extra,
});
const escFirst = escCode("attempt-1");
const escSecond = escCode("attempt-2", { tree_sha: ESC_TREE_B });
const escalatedUsage = (attempt_id, task_id = TASK_A) => ({ task_id, event: "escalated", attempt_id });

check("FX-F4-RPL262-M01-CANDIDATE-NOT-PERMITTED", "같은 지문 2회는 CRITICAL 승격 후보일 뿐 승격 허용이 아님", () => {
  const result = decideRetry({
    attempt_boundary: NO_CLAIM_NO_DISPATCH,
    failure: escSecond,
    candidate: { tree_sha: ESC_TREE_B },
    previous_failures: [escFirst],
    escalation_history: VERIFIED_EMPTY_HISTORY,
  });
  assert.equal(result.code, "ESCALATION_CANDIDATE");
  assert.equal(result.status, "CANDIDATE");
  assert.equal(result.execution_state, "CRITICAL");
  assert.equal(result.escalation, "candidate");
  assert.equal(result.escalation_allowed, false);
  assert.equal(result.retry_allowed, false);
  assert.equal(result.attempt_settings.requested, "UNKNOWN");
  assert.equal(result.attempt_settings.effective, "UNKNOWN");
});

check("FX-F4-RPL262-M01-EVIDENCE-CONJUNCTION", "승격 허용은 4개 증거가 모두 참이고 등록 검증자가 있을 때만 true", () => {
  assert.equal(typeof f4Lib.escalationPermission, "function", "escalationPermission must be exported");
  const all = {
    registered: true,
    one_step_higher: true,
    unused_for_task: true,
    predecessor_stopped_or_handed_off: true,
  };
  const verifyRegistration = () => true;
  assert.equal(f4Lib.escalationPermission(all, verifyRegistration), true);
  for (const key of Object.keys(all)) {
    assert.equal(f4Lib.escalationPermission({ ...all, [key]: false }, verifyRegistration), false, key + " false");
    assert.equal(f4Lib.escalationPermission({ ...all, [key]: undefined }, verifyRegistration), false, key + " missing");
  }
  assert.equal(f4Lib.escalationPermission(all, undefined), false, "unimplemented registration format is false");
  assert.equal(f4Lib.escalationPermission(all, () => { throw new Error("boom"); }), false);
});

check("FX-F4-RPL262-M01-NEVER-ALLOWED-IN-DECISIONS", "decideRetry 판정은 어떤 입력에서도 escalation_allowed를 true로 만들지 않음", () => {
  const inputs = [
    { failure: escSecond, previous_failures: [escFirst], escalation_history: VERIFIED_EMPTY_HISTORY },
    { failure: escCode("attempt-7"), previous_failures: [escFirst, escSecond], escalation_history: [escalatedUsage("attempt-3")] },
    { failure: escCode("attempt-8", { task_id: TASK_B }), previous_failures: [escFirst], escalation_history: VERIFIED_EMPTY_HISTORY },
  ];
  for (const input of inputs) {
    const result = decideRetry({
      attempt_boundary: NO_CLAIM_NO_DISPATCH,
      candidate: { tree_sha: ESC_TREE_E },
      ...input,
    });
    assert.equal(result.escalation_allowed, false, result.code);
    if (result.review_gate !== undefined) assert.equal(result.review_gate, "UNCHANGED");
  }
});

check("FX-F4-RPL262-M02-ESCALATED-WRITER-FAILS-LANE-BLOCKED", "승격 Writer가 다시 실패하면 지문과 무관하게 해당 Lane만 BLOCKED", () => {
  const result = decideRetry({
    attempt_boundary: NO_CLAIM_NO_DISPATCH,
    failure: escCode("attempt-3", { failure_fingerprint: ESC_FP_B, tree_sha: ESC_TREE_C, effective_settings: "observed-tier" }),
    candidate: { tree_sha: ESC_TREE_D },
    previous_failures: [escFirst, escSecond],
    escalation_history: [escalatedUsage("attempt-3")],
  });
  assert.equal(result.status, "STOP");
  assert.equal(result.code, "LANE_BLOCKED");
  assert.equal(result.escalation, "lane_blocked");
  assert.equal(result.scope, "lane");
  assert.equal(result.retry_allowed, false);
  assert.equal(result.escalation_allowed, false);
  assert.equal(result.execution_state, "CRITICAL");
  assert.equal(result.attempt_settings.requested, "UNKNOWN");
  assert.equal(result.attempt_settings.effective, "observed-tier");
});

check("FX-F4-RPL262-M02-FINGERPRINT-CHANGE-KEEPS-USAGE", "지문이 바뀌어도 작업당 승격 사용 이력이 유지되어 두 번째 승격이 없음", () => {
  const history = [escalatedUsage("attempt-3")];
  const firstNewFinding = decideRetry({
    attempt_boundary: NO_CLAIM_NO_DISPATCH,
    failure: escCode("attempt-4", { failure_fingerprint: ESC_FP_B, tree_sha: ESC_TREE_C }),
    candidate: { tree_sha: ESC_TREE_D },
    previous_failures: [],
    escalation_history: history,
  });
  assert.equal(firstNewFinding.retry_allowed, true, "one bounded default re-evaluation is still allowed");
  assert.equal(firstNewFinding.escalation_allowed, false);
  const secondNewFinding = decideRetry({
    attempt_boundary: NO_CLAIM_NO_DISPATCH,
    failure: escCode("attempt-5", { failure_fingerprint: ESC_FP_B, tree_sha: ESC_TREE_D }),
    candidate: { tree_sha: ESC_TREE_E },
    previous_failures: [escCode("attempt-4", { failure_fingerprint: ESC_FP_B, tree_sha: ESC_TREE_C })],
    escalation_history: history,
  });
  assert.equal(secondNewFinding.code, "LANE_BLOCKED");
  assert.equal(secondNewFinding.escalation_allowed, false);
});

check("FX-F4-RPL262-M02-MISSING-HISTORY-NO-ESCALATION", "승격 이력이 없으면(누락) 승격 후보도 만들지 않고 중단", () => {
  const result = decideRetry({
    attempt_boundary: NO_CLAIM_NO_DISPATCH,
    failure: escSecond,
    candidate: { tree_sha: ESC_TREE_B },
    previous_failures: [escFirst],
  });
  assert.equal(result.code, "ESCALATION_HISTORY_UNVERIFIED");
  assert.equal(result.retry_allowed, false);
  assert.equal(result.escalation_allowed, false);
});

check("FX-F4-RPL262-M02-CONFLICTING-HISTORY-NO-ESCALATION", "충돌·형식 오류 이력은 추가 승격 금지", () => {
  const conflicting = decideRetry({
    attempt_boundary: NO_CLAIM_NO_DISPATCH,
    failure: escSecond,
    candidate: { tree_sha: ESC_TREE_B },
    previous_failures: [escFirst],
    escalation_history: [escalatedUsage("attempt-3"), escalatedUsage("attempt-9")],
  });
  assert.equal(conflicting.code, "ESCALATION_HISTORY_UNVERIFIED");
  assert.equal(conflicting.escalation_allowed, false);
  const malformed = decideRetry({
    attempt_boundary: NO_CLAIM_NO_DISPATCH,
    failure: escSecond,
    candidate: { tree_sha: ESC_TREE_B },
    previous_failures: [escFirst],
    escalation_history: [{ event: "escalated", attempt_id: "attempt-3" }],
  });
  assert.equal(malformed.code, "ESCALATION_HISTORY_UNVERIFIED");
  assert.equal(malformed.escalation_allowed, false);
});

check("FX-F4-RPL262-M02-RESUME-PRESERVES-USAGE", "Resume 후에도 소진 이력으로 같은 판정을 재현하고 이력 누락 시 승격 금지", () => {
  const history = [escalatedUsage("attempt-3")];
  const failure = escCode("attempt-3", { tree_sha: ESC_TREE_C });
  const before = decideRetry({
    attempt_boundary: NO_CLAIM_NO_DISPATCH,
    failure,
    candidate: { tree_sha: ESC_TREE_D },
    previous_failures: [escFirst, escSecond],
    escalation_history: history,
  });
  const after = decideRetry({
    attempt_boundary: NO_CLAIM_NO_DISPATCH,
    failure: JSON.parse(JSON.stringify(failure)),
    candidate: { tree_sha: ESC_TREE_D },
    previous_failures: JSON.parse(JSON.stringify([escFirst, escSecond])),
    escalation_history: JSON.parse(JSON.stringify(history)),
  });
  assert.deepEqual(after, before);
  assert.equal(before.code, "LANE_BLOCKED");
  const dropped = decideRetry({
    attempt_boundary: NO_CLAIM_NO_DISPATCH,
    failure,
    candidate: { tree_sha: ESC_TREE_D },
    previous_failures: [escFirst, escSecond],
  });
  assert.equal(dropped.code, "ESCALATION_HISTORY_UNVERIFIED", "dropped history must fail closed");
  assert.equal(dropped.escalation_allowed, false);
});

check("FX-F4-RPL262-M02-RESEND-OF-TRIGGER-NOT-NEW-ESCALATION", "승격 후 같은 요청 재전송은 새 승격 후보를 만들지 않음", () => {
  const result = decideRetry({
    attempt_boundary: NO_CLAIM_NO_DISPATCH,
    failure: escSecond,
    candidate: { tree_sha: ESC_TREE_B },
    previous_failures: [escFirst],
    escalation_history: [escalatedUsage("attempt-3")],
  });
  assert.notEqual(result.code, "ESCALATION_CANDIDATE");
  assert.equal(result.code, "LANE_BLOCKED");
  assert.equal(result.escalation_allowed, false);
});

check("FX-F4-RPL262-M02-OTHER-TASK-USAGE-DOES-NOT-LEAK", "다른 작업의 승격 이력은 이 작업의 승격 사용으로 보지 않음", () => {
  const result = decideRetry({
    attempt_boundary: NO_CLAIM_NO_DISPATCH,
    failure: escSecond,
    candidate: { tree_sha: ESC_TREE_B },
    previous_failures: [escFirst],
    escalation_history: [escalatedUsage("attempt-3", TASK_B)],
  });
  assert.equal(result.code, "ESCALATION_CANDIDATE");
  assert.equal(result.escalation_allowed, false);
});

check("FX-F4-RPL262-M03-OTHER-TASK-NOT-SUMMED", "다른 작업의 같은 지문은 합산하지 않음", () => {
  const result = decideRetry({
    attempt_boundary: NO_CLAIM_NO_DISPATCH,
    failure: escCode("attempt-9", { task_id: TASK_B, tree_sha: ESC_TREE_B }),
    candidate: { tree_sha: ESC_TREE_C },
    previous_failures: [escFirst],
    escalation_history: VERIFIED_EMPTY_HISTORY,
  });
  assert.equal(result.code, "CODE_CHANGED");
  assert.equal(result.retry_allowed, true);
  assert.equal(result.escalation_allowed, false);
});

check("FX-F4-RPL262-M03-IDENTITY-MISSING-NO-ESCALATION", "attempt 또는 task 식별자가 없으면 승격 금지", () => {
  const { attempt_id: _a, ...noAttempt } = escSecond;
  const failureNoAttempt = decideRetry({
    attempt_boundary: NO_CLAIM_NO_DISPATCH,
    failure: noAttempt,
    candidate: { tree_sha: ESC_TREE_B },
    previous_failures: [escFirst],
    escalation_history: VERIFIED_EMPTY_HISTORY,
  });
  assert.equal(failureNoAttempt.code, "ESCALATION_IDENTITY_MISSING");
  assert.equal(failureNoAttempt.escalation_allowed, false);
  const { task_id: _t, ...noTask } = escSecond;
  const failureNoTask = decideRetry({
    attempt_boundary: NO_CLAIM_NO_DISPATCH,
    failure: noTask,
    candidate: { tree_sha: ESC_TREE_B },
    previous_failures: [escFirst],
    escalation_history: VERIFIED_EMPTY_HISTORY,
  });
  assert.equal(failureNoTask.code, "ESCALATION_IDENTITY_MISSING");
  assert.equal(failureNoTask.escalation_allowed, false);
  const priorNoAttempt = decideRetry({
    attempt_boundary: NO_CLAIM_NO_DISPATCH,
    failure: escSecond,
    candidate: { tree_sha: ESC_TREE_B },
    previous_failures: [{ ...escFirst, attempt_id: undefined }],
    escalation_history: VERIFIED_EMPTY_HISTORY,
  });
  assert.equal(priorNoAttempt.code, "ESCALATION_IDENTITY_MISSING");
  assert.equal(priorNoAttempt.escalation_allowed, false);
});

check("FX-F4-RPL262-M03-RESEND-COUNTED-ONCE", "같은 attempt 재전송은 1회로 집계해 승격하지 않음", () => {
  const result = decideRetry({
    attempt_boundary: NO_CLAIM_NO_DISPATCH,
    failure: escFirst,
    candidate: { tree_sha: ESC_TREE_B },
    previous_failures: [escFirst],
    escalation_history: VERIFIED_EMPTY_HISTORY,
  });
  assert.equal(result.code, "CODE_CHANGED");
  assert.equal(result.escalation_allowed, false);
});

check("FX-F4-RPL262-M03-NON-REPEAT-KINDS-NOT-COUNTED", "재전송·중복 검수·새 결함·CI 대기·권한·Owner Gate·Runtime 미지원은 반복 실패로 세지 않음", () => {
  const kinds = [
    "resend",
    "duplicate_review",
    "new_defect",
    "ci_wait",
    "permission_denied",
    "owner_gate",
    "runtime_unsupported",
  ];
  for (const kind of kinds) {
    const priorKind = decideRetry({
      attempt_boundary: NO_CLAIM_NO_DISPATCH,
      failure: escSecond,
      candidate: { tree_sha: ESC_TREE_C },
      previous_failures: [{ ...escFirst, kind }],
      escalation_history: VERIFIED_EMPTY_HISTORY,
    });
    assert.equal(priorKind.code, "CODE_CHANGED", "prior kind " + kind);
    assert.equal(priorKind.escalation_allowed, false, "prior kind " + kind);
    const currentKind = decideRetry({
      attempt_boundary: NO_CLAIM_NO_DISPATCH,
      failure: { ...escSecond, kind },
      candidate: { tree_sha: ESC_TREE_C },
      previous_failures: [escFirst],
      escalation_history: VERIFIED_EMPTY_HISTORY,
    });
    assert.notEqual(currentKind.code, "ESCALATION_CANDIDATE", "current kind " + kind);
    assert.equal(currentKind.escalation_allowed, false, "current kind " + kind);
  }
});

check("FX-F4-RPL262-REPEAT-NEW-FINDING-NOT-COUNTED", "다른 지문의 새 결함은 반복 실패로 집계하지 않음", () => {
  const result = decideRetry({
    attempt_boundary: NO_CLAIM_NO_DISPATCH,
    failure: escCode("attempt-3", { failure_fingerprint: ESC_FP_B, tree_sha: ESC_TREE_B }),
    candidate: { tree_sha: ESC_TREE_C },
    previous_failures: [escFirst],
    escalation_history: VERIFIED_EMPTY_HISTORY,
  });
  assert.equal(result.code, "CODE_CHANGED");
  assert.equal(result.escalation, "none");
  assert.equal(result.escalation_allowed, false);
});

check("FX-F4-RPL262-REPEAT-PERMISSION-NO-ESCALATION", "권한·환경 거부는 승격 없이 기존 STOP", () => {
  const result = decideRetry({
    attempt_boundary: NO_CLAIM_NO_DISPATCH,
    failure: {
      attempt_id: "attempt-p2",
      class: "environment",
      failure_fingerprint: "permission-denied:repo-write",
      environment_fingerprint: "env-b",
    },
    candidate: { environment_fingerprint: "env-c" },
    previous_failures: [{
      attempt_id: "attempt-p1",
      class: "environment",
      failure_fingerprint: "permission-denied:repo-write",
      environment_fingerprint: "env-a",
    }],
  });
  assert.equal(result.status, "STOP");
  assert.equal(result.escalation, "none");
  assert.equal(result.escalation_allowed, false);
});

check("FX-F4-RPL262-REPEAT-CANDIDATE-REVIEW-OWNER-GATE", "승격 후보·차단 판정이 독립 검수와 Owner Gate를 바꾸지 않음", () => {
  const candidate = decideRetry({
    attempt_boundary: NO_CLAIM_NO_DISPATCH,
    failure: escSecond,
    candidate: { tree_sha: ESC_TREE_B },
    previous_failures: [escFirst],
    escalation_history: VERIFIED_EMPTY_HISTORY,
  });
  const blocked = decideRetry({
    attempt_boundary: NO_CLAIM_NO_DISPATCH,
    failure: escCode("attempt-3", { tree_sha: ESC_TREE_C }),
    candidate: { tree_sha: ESC_TREE_D },
    previous_failures: [escFirst, escSecond],
    escalation_history: [escalatedUsage("attempt-3")],
  });
  for (const item of [candidate, blocked]) {
    assert.equal(item.review_gate, "UNCHANGED");
    assert.equal(item.owner_gate, "UNCHANGED");
    assert.equal(item.merge_authorized, undefined);
  }
  assert.equal(candidate.independent_review_required, true);
});

if (FAILED.length > 0) {
  throw new Error("RPL-262 escalation fixtures failed: " + FAILED.join(", "));
}

process.stdout.write("F4 execution-capability fixtures: " + PASS.length + " passed\n");
