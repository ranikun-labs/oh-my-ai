#!/usr/bin/env node
// OAuth Lambda 패키지 완결성 시험 (RPL-447). AWS·npm을 쓰지 않는다.
// 확인하는 것: server/oauth/*.mjs가 server/oauth 밖 파일을 상대 import하면(그 파일이 또 상대 import하는 것까지 따라서),
// 그 파일이 server/deploy/oauth-lambda-deploy.sh의 PACKAGE_PATHS 안에 있어야 한다.
// 빠지면 배포 패키지에서 모듈 해석이 실패하고 핸들러가 503으로 닫힌다(RPL-447 DEV 장애 원인).
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, "..");
const SCRIPT = path.join(ROOT, "server", "deploy", "oauth-lambda-deploy.sh");
const OAUTH_DIR = path.join(ROOT, "server", "oauth");

// 스크립트 본문에서 PACKAGE_PATHS 배열 항목을 읽는다(줄 이어쓰기 \ 처리 포함).
function packagePaths(text) {
  const m = /^PACKAGE_PATHS=\(([\s\S]*?)\)/m.exec(text);
  assert.ok(m, "PACKAGE_PATHS 배열이 없다");
  return m[1].replace(/\\\n/g, " ").split(/\s+/).filter(Boolean);
}

// 상대 import 대상(정적 from, 동적 import)을 모은다. 저장소 상대 경로로 돌려준다.
function relativeImportsOf(absFile) {
  const text = fs.readFileSync(absFile, "utf8");
  const specs = [];
  for (const m of text.matchAll(/(?:\bfrom\s+|\bimport\s*\(\s*)["'](\.{1,2}\/[^"']+)["']/g)) specs.push(m[1]);
  return specs.map((s) => path.relative(ROOT, path.resolve(path.dirname(absFile), s)).split(path.sep).join("/"));
}

// PACKAGE_PATHS 항목이 파일 하나를 덮는지(같은 경로이거나 디렉터리 항목 아래인지).
function covered(rel, entries) {
  return entries.some((e) => rel === e || rel.startsWith(`${e}/`));
}

// server/oauth/*.mjs에서 시작해 상대 import를 따라 가며, 저장소 안의 모든 도달 파일을 모은다.
function reachableFromOauth() {
  const seen = new Set();
  const queue = fs.readdirSync(OAUTH_DIR).filter((f) => f.endsWith(".mjs")).map((f) => `server/oauth/${f}`);
  while (queue.length) {
    const rel = queue.shift();
    if (seen.has(rel)) continue;
    seen.add(rel);
    const abs = path.join(ROOT, rel);
    if (!fs.existsSync(abs)) {
      seen.add(`MISSING:${rel}`);
      continue;
    }
    for (const next of relativeImportsOf(abs)) queue.push(next);
  }
  return [...seen];
}

test("OAuth 패키지 완결성: server/oauth가 도달하는 상대 import 대상은 모두 PACKAGE_PATHS 안에 있다", () => {
  const entries = packagePaths(fs.readFileSync(SCRIPT, "utf8"));
  const reached = reachableFromOauth();
  const missingTargets = reached.filter((r) => r.startsWith("MISSING:"));
  assert.deepEqual(missingTargets, [], "상대 import 대상 파일이 저장소에 없다");
  const outside = reached.filter((r) => !r.startsWith("server/oauth/") && !r.startsWith("MISSING:"));
  assert.ok(outside.length > 0, "시험 전제: server/oauth 밖 import가 최소 1개 있어야 한다(없어지면 이 시험을 다시 본다)");
  const notPackaged = outside.filter((rel) => !covered(rel, entries));
  assert.deepEqual(notPackaged, [], `PACKAGE_PATHS에 없는 상대 import 대상: ${notPackaged.join(", ")}`);
});

test("OAuth 패키지 완결성: server/oauth 안의 파일은 PACKAGE_PATHS 항목으로 이미 덮인다", () => {
  const entries = packagePaths(fs.readFileSync(SCRIPT, "utf8"));
  assert.ok(covered("server/oauth/lambda-entry.mjs", entries), "server/oauth 디렉터리가 PACKAGE_PATHS에 없다");
});

test("OAuth 패키지 완결성: 배포 스크립트 주석이 상대 import 사실을 틀리게 적지 않는다", () => {
  const text = fs.readFileSync(SCRIPT, "utf8");
  assert.doesNotMatch(text, /server\/oauth는 server\/ 밖을 import하지 않는다/);
});
