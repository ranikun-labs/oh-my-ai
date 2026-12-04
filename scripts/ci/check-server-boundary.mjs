#!/usr/bin/env node
// 경계 검사: server/ 밖의 JS·TS 코드가 server/를 import하면 실패한다.
// server/는 독립 패키지(람다 이관 대상)라서 밖에서 안쪽 코드에 기대면 나중에 떼어낼 수 없다.
// 상대·절대·file: 경로 import만 본다. 패키지 이름 import는 server/ 경로를 가리킬 수 없으므로 검사하지 않는다.
// 사용법: node scripts/ci/check-server-boundary.mjs [--root DIR]
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = path.resolve(here, "..", "..");
const SERVER_DIR_NAME = "server";
const SKIP_DIRS = new Set([".git", "node_modules", ".claude", ".oh-my-ai"]);
const CODE_FILE = /\.(mjs|cjs|js|mts|cts|ts|tsx|jsx)$/;

// import/export ... from "x", import("x"), require("x"), import "x"
const SPECIFIER_PATTERNS = [
  /\bimport\s+(?:[\s\S]*?\s+from\s+)?["']([^"']+)["']/g,
  /\bexport\s+[\s\S]*?\s+from\s+["']([^"']+)["']/g,
  /\bimport\(\s*["']([^"']+)["']\s*\)/g,
  /\brequire\(\s*["']([^"']+)["']\s*\)/g,
];

function walk(dir, out) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) walk(path.join(dir, entry.name), out);
    } else if (entry.isFile() && CODE_FILE.test(entry.name)) {
      out.push(path.join(dir, entry.name));
    }
  }
  return out;
}

function specifiersOf(text) {
  const found = [];
  for (const pattern of SPECIFIER_PATTERNS) {
    for (const match of text.matchAll(pattern)) found.push(match[1]);
  }
  return found;
}

function resolveLocal(fromFile, specifier) {
  if (specifier.startsWith("file:")) {
    try { return fileURLToPath(specifier); } catch { return null; }
  }
  if (specifier.startsWith("./") || specifier.startsWith("../") || specifier.startsWith("/")) {
    return path.resolve(path.dirname(fromFile), specifier);
  }
  return null;
}

/**
 * 위반 목록을 돌려준다. 빈 배열이면 통과.
 * options.root: 검사할 저장소 루트 (테스트는 임시 디렉터리를 넣는다).
 */
export function checkServerBoundary({ root = DEFAULT_ROOT } = {}) {
  const absRoot = path.resolve(root);
  const serverDir = path.join(absRoot, SERVER_DIR_NAME);
  const inside = (target, dir) => target === dir || target.startsWith(dir + path.sep);
  const violations = [];
  for (const file of walk(absRoot, [])) {
    if (inside(file, serverDir)) continue; // server/ 안쪽 코드는 검사 대상이 아니다
    const text = fs.readFileSync(file, "utf8");
    for (const specifier of specifiersOf(text)) {
      const target = resolveLocal(file, specifier);
      if (target !== null && inside(target, serverDir)) {
        violations.push({ file: path.relative(absRoot, file), specifier });
      }
    }
  }
  return violations;
}

const isMain = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const rootFlag = process.argv.indexOf("--root");
  const root = rootFlag === -1 ? DEFAULT_ROOT : path.resolve(process.argv[rootFlag + 1]);
  const violations = checkServerBoundary({ root });
  if (violations.length > 0) {
    for (const v of violations) process.stderr.write(`server boundary violation: ${v.file} imports ${v.specifier}\n`);
    process.exit(1);
  }
  process.stdout.write("server boundary check: OK\n");
}
