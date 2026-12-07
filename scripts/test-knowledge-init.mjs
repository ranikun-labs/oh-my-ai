#!/usr/bin/env node
// RPL-295 knowledge init 테스트: 빈 레포 생성, 재실행 무변경(멱등), 기존 파일·관례 보존, dry-run 무쓰기.
// 모든 대상은 임시 디렉터리다. 실제 docs 레포는 건드리지 않는다.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CLI = path.join(repoRoot, "scripts", "oh-my-ai.mjs");
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "knowledge-init-test-")));
let failed = 0;

function cli(args) {
  const r = spawnSync(process.execPath, [CLI, "knowledge", ...args], { encoding: "utf8" });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

function snapshot(dir) {
  const files = {};
  const walk = rel => {
    for (const e of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.name === ".git") continue;
      if (e.isDirectory()) walk(r);
      else files[r] = fs.readFileSync(path.join(dir, r), "utf8");
    }
  };
  walk("");
  return files;
}

function fixture(name, files = {}) {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  spawnSync("git", ["init", "-q", dir]);
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), content);
  }
  return dir;
}

function test(name, fn) {
  try {
    fn();
    console.log(`PASS ${name}`);
  } catch (e) {
    failed += 1;
    console.log(`FAIL ${name}\n${e.stack}`);
  }
}

test("dry-run on empty repo writes nothing and plans 4-slot structure", () => {
  const dir = fixture("empty-dry");
  const r = cli(["init", dir]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /\(dry-run\)/);
  for (const p of ["adr/README.md", "decisions/README.md", "history/README.md", "README.md", "templates/knowledge-frontmatter.md", "knowledge-manifest.json"]) {
    assert.match(r.out, new RegExp(`create\\s+${p.replace(/\./g, "\\.")}`), p);
  }
  assert.deepEqual(snapshot(dir), {});
});

test("apply on empty repo creates structure, then rerun is a no-op", () => {
  const dir = fixture("empty-apply");
  const r = cli(["init", dir, "--apply"]);
  assert.equal(r.code, 0, r.err);
  const first = snapshot(dir);
  assert.ok(first["adr/README.md"] && first["decisions/README.md"] && first["history/README.md"]);
  assert.match(first["README.md"].split("\n")[0], /^이 레포는 empty-apply의 정본 spec이다\.$/);
  assert.match(first["templates/knowledge-frontmatter.md"], /^---\nid: /);
  assert.deepEqual(JSON.parse(first["knowledge-manifest.json"]).documents, []);
  const again = cli(["init", dir, "--apply"]);
  assert.equal(again.code, 0, again.err);
  assert.match(again.out, /변경 없음/);
  assert.deepEqual(snapshot(dir), first);
  const dry = cli(["init", dir]);
  assert.match(dry.out, /변경 없음/);
  assert.doesNotMatch(dry.out, /^\s+create /m);
  assert.equal(cli(["check", dir]).code, 0);
});

test("existing files and conventions are preserved (0 overwrites)", () => {
  const dir = fixture("existing", {
    "README.md": "# My Docs\n\n원래 내용\n",
    "docs/adr/ADR-0001-first.md": "# ADR-0001\n",
    "docs/decision-log.md": "# 결정 로그\n",
    "templates/knowledge-frontmatter.md": "사용자 템플릿\n",
  });
  const before = snapshot(dir);
  const r = cli(["init", dir, "--apply"]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /exists\s+docs\/adr\//);
  assert.match(r.out, /exists\s+docs\/decision-log\.md/);
  assert.match(r.out, /manual\s+README\.md/);
  const after = snapshot(dir);
  for (const [p, c] of Object.entries(before)) assert.equal(after[p], c, `${p} must be unchanged`);
  assert.ok(!fs.existsSync(path.join(dir, "docs/decisions")), "decisions/ must not be created when decision-log.md exists");
  assert.ok(after["docs/history/README.md"], "missing history slot is created under docs/");
  const created = Object.keys(after).filter(p => !(p in before)).sort();
  assert.deepEqual(created, ["docs/history/README.md", "knowledge-manifest.json"]);
});

test("init refuses to write through a symlinked directory outside the repo", () => {
  const outside = fs.mkdtempSync(path.join(root, "outside-"));
  const dir = fixture("symlink");
  fs.mkdirSync(path.join(dir, "docs"));
  fs.symlinkSync(outside, path.join(dir, "templates"));
  const r = cli(["init", dir, "--apply"]);
  assert.notEqual(r.code, 0);
  assert.deepEqual(fs.readdirSync(outside), []);
});

test("usage errors exit 2", () => {
  assert.equal(cli(["init"]).code, 2);
  assert.equal(cli(["bogus", root]).code, 2);
  assert.equal(cli(["check", root, "--apply"]).code, 2);
  assert.equal(cli(["init", path.join(root, "nope")]).code, 2);
});

test("README with YAML frontmatter before the guidance line is treated as exists (no manual action)", () => {
  const dir = fixture("readme-frontmatter", {
    "README.md": "---\ntitle: Docs\nowner: product\n---\n\n이 레포는 Carelog의 정본 spec이다.\n\n# Docs\n",
  });
  const before = snapshot(dir);
  const dry = cli(["init", dir]);
  assert.equal(dry.code, 0, dry.err);
  assert.match(dry.out, /exists\s+README\.md\s+— README 첫 줄 안내 있음/);
  assert.doesNotMatch(dry.out, /manual\s+README\.md/);
  const applied = cli(["init", dir, "--apply"]);
  assert.equal(applied.code, 0, applied.err);
  assert.deepEqual(snapshot(dir)["README.md"], before["README.md"], "README must not be overwritten");
});

test("README with frontmatter but no guidance line stays manual", () => {
  const dir = fixture("readme-frontmatter-bad", {
    "README.md": "---\ntitle: Docs\n---\n\n그냥 설명\n",
  });
  const dry = cli(["init", dir]);
  assert.match(dry.out, /manual\s+README\.md/);
});

fs.rmSync(root, { recursive: true, force: true });
if (failed) {
  console.log(`${failed} test(s) failed`);
  process.exit(1);
}
console.log("all knowledge init tests passed");
