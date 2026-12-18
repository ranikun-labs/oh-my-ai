#!/usr/bin/env node
// RPL-511: 출하 정책 파일(config/review-policy.json)의 통합 브랜치·병합 방식 값이 코드 기본값과 같은지 확인한다.
// 정책 파일이 없거나 깨졌을 때의 동작(코드 기본값)과 정상 정책의 값이 어긋나면 기본 동작이 바뀐 것이므로 실패시킨다.
// 실제 GitHub·네트워크에 접근하지 않는다.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  DEFAULT_POLICY_PATH, FALLBACK_INTEGRATION_BASES, FAILSAFE_INTEGRATION_BASES,
  FALLBACK_MERGE_METHOD, MERGE_METHODS, isPromotionBranchName, loadBranchPolicy,
} from "./lib/review-receipt.mjs";

const HARNESS_REPO = "ranikun-labs/oh-my-ai";
const policy = JSON.parse(readFileSync(DEFAULT_POLICY_PATH, "utf8"));
let n = 0;
const t = (name, fn) => { fn(); n++; console.log(`ok - ${name}`); };

t("출하 정책의 기본 통합 브랜치는 코드 기본값(FALLBACK)과 같다", () => {
  assert.deepEqual([...policy.integration_branches.default], [...FALLBACK_INTEGRATION_BASES.default]);
});

t("출하 정책의 oh-my-ai 통합 브랜치는 코드 기본값과 같다(master·dev)", () => {
  assert.deepEqual(
    [...policy.integration_branches.repos[HARNESS_REPO]],
    [...FALLBACK_INTEGRATION_BASES.repos[HARNESS_REPO]],
  );
});

t("출하 정책의 병합 방식은 코드 기본값(rebase)과 같고 허용 목록 안에 있다", () => {
  assert.equal(policy.merge_methods.integration, FALLBACK_MERGE_METHOD);
  assert.ok(MERGE_METHODS.includes(policy.merge_methods.integration));
});

t("fail-safe 기준의 oh-my-ai 통합 브랜치는 기본값의 부분집합이다(정책 깨짐 시 넓어지지 않는다)", () => {
  const safe = FAILSAFE_INTEGRATION_BASES.repos[HARNESS_REPO];
  const base = FALLBACK_INTEGRATION_BASES.repos[HARNESS_REPO];
  for (const b of safe) assert.ok(base.includes(b), `${b} 는 기본값에 없다`);
});

t("출하 정책을 실제로 읽으면 정책 파일 값이 적용되고 병합 방식 경고가 없다", () => {
  const bp = loadBranchPolicy(DEFAULT_POLICY_PATH);
  assert.equal(bp.sources.mergeMethod, "policy-file");
  assert.equal(bp.mergeMethod, FALLBACK_MERGE_METHOD);
  assert.deepEqual([...bp.integration.repos[HARNESS_REPO]], [...FALLBACK_INTEGRATION_BASES.repos[HARNESS_REPO]]);
  assert.ok(!bp.warnings.some((w) => /merge_methods/.test(w)), JSON.stringify(bp.warnings));
});

t("승격 이름(main 등)은 통합 브랜치로 들어 있지 않다(oh-my-ai 의 master 만 기존 계약으로 허용)", () => {
  const lists = [policy.integration_branches.default, ...Object.values(policy.integration_branches.repos)];
  for (const list of lists) {
    for (const b of list) {
      if (isPromotionBranchName(b)) assert.equal(b, "master", `승격 이름 ${b} 가 통합 브랜치에 있다`);
    }
  }
});

console.log(`rpl511 preset defaults: ${n} tests passed`);
