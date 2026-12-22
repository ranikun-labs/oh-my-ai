#!/usr/bin/env node
// RPL-608 2단계 동등성 시험: 직접 읽기(git 객체)가 허용된 경우 임시 폴더 방식과 목록·바이트가 같은지,
// 그리고 불확실한 사례(예외 규칙)는 직접 읽기를 허용하지 않는지 확인한다. 임시 저장소만 쓴다.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createLocalSource } from "./lib/knowledge-local.mjs";
import { createGitSource, directReadEligibility, listTree } from "./lib/knowledge-git-source.mjs";

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "knowledge-git-source-test-")));
const GIT = ["-c", "user.name=test", "-c", "user.email=test@example.com"];
let failed = 0;

function git(cwd, args) {
  const r = spawnSync("git", [...GIT, "-C", cwd, ...args], { encoding: "utf8" });
  assert.equal(r.status, 0, `git ${args.join(" ")} failed: ${r.stderr}`);
  return r.stdout.trim();
}

// 기존 방식(참조): 커밋 트리를 임시 폴더에 풀고 로컬 원천으로 읽는다. resolve 의 extractTree 와 같은 절차.
function referenceSource(clone, sha) {
  const tmp = fs.mkdtempSync(path.join(base, "ref-"));
  const idx = path.join(tmp, "..index");
  const env = { ...process.env, GIT_INDEX_FILE: idx };
  spawnSync("git", ["-C", clone, "read-tree", sha], { env });
  spawnSync("git", ["-C", clone, "checkout-index", "-a", "-f", `--prefix=${tmp}${path.sep}`], { env });
  fs.rmSync(idx, { force: true });
  git(tmp, ["init", "-q"]);
  return createLocalSource(tmp);
}

function mkRepo(name, files, { setup } = {}) {
  const dir = path.join(base, `repo-${name}`);
  fs.mkdirSync(dir, { recursive: true });
  git(dir, ["init", "-q", "-b", "main"]);
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    if (typeof content === "object") fs.symlinkSync(content.link, abs);
    else fs.writeFileSync(abs, content, typeof content === "string" ? "utf8" : undefined);
  }
  if (setup) setup(dir);
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", "fixture", "--allow-empty"]);
  const sha = git(dir, ["rev-parse", "HEAD"]);
  return { dir, sha };
}

const MANIFEST = "knowledge-manifest.json";
const md = (t) => `---\nid: X\n---\n# ${t}\n\n본문\n`;
const CASES = [
  { name: "plain", expect: true, files: { [MANIFEST]: "{}\n", "adr/A.md": md("A") } },
  { name: "wildcard_rule", expect: false, files: { [MANIFEST]: "{}\n", ".gitignore": "*.log\n", "adr/A.md": md("A") } },
  { name: "folder_rule_matches_doc", expect: false, setup: d => git(d, ["add", "-f", "drafts/A.md"]), files: { [MANIFEST]: "{}\n", ".gitignore": "drafts/\n", "drafts/A.md": md("A") } },
  { name: "negation_rule", expect: false, files: { [MANIFEST]: "{}\n", ".gitignore": "*.md\n!keep.md\n", "keep.md": md("K") } },
  { name: "subdir_gitignore", expect: false, files: { [MANIFEST]: "{}\n", "adr/.gitignore": "x\n", "adr/A.md": md("A") } },
  { name: "crlf_in_gitignore", expect: false, files: { [MANIFEST]: "{}\n", ".gitignore": "build\r\n", "adr/A.md": md("A") } },
  { name: "bom_in_gitignore", expect: false, files: { [MANIFEST]: "{}\n", ".gitignore": "\u{feff}build\n", "adr/A.md": md("A") } },
  { name: "tracked_ignored_doc", expect: false, setup: d => git(d, ["add", "-f", "secret.md"]), files: { [MANIFEST]: "{}\n", ".gitignore": "secret.md\n", "secret.md": md("S") } },
  { name: "symlink_md", expect: true, files: { [MANIFEST]: "{}\n", "adr/A.md": md("A"), "adr/LINK.md": { link: "A.md" } } },
  { name: "non_ascii_path", expect: true, files: { [MANIFEST]: "{}\n", "조사/한글-문서.md": md("한글") } },
  { name: "gitattributes_eol", expect: false, files: { [MANIFEST]: "{}\n", ".gitattributes": "*.md text eol=crlf\n", "adr/A.md": md("A") } },
  { name: "unrelated_folder_rule", expect: true, files: { [MANIFEST]: "{}\n", ".gitignore": "build/\n", "adr/A.md": md("A") } },
  { name: "trailing_space_rule", expect: false, files: { [MANIFEST]: "{}\n", ".gitignore": "tmp \n", "adr/A.md": md("A") } },
  { name: "autocrlf_config", expect: false, setup: d => git(d, ["config", "core.autocrlf", "true"]), files: { [MANIFEST]: "{}\n", "adr/A.md": md("A") } },
  { name: "info_exclude_rule", expect: false, setup: d => fs.appendFileSync(path.join(d, ".git", "info", "exclude"), "*.md\n"), files: { [MANIFEST]: "{}\n", "adr/A.md": md("A") } },
  { name: "submodule_entry", expect: true, files: { [MANIFEST]: "{}\n", "adr/A.md": md("A") }, setup: d => {
    git(d, ["update-index", "--add", "--cacheinfo", "160000,0123456789012345678901234567890123456789,vendor/sub"]);
  } },
  { name: "crlf_content_no_attrs", expect: true, files: { [MANIFEST]: "{}\n", "adr/A.md": "---\r\nid: X\r\n---\r\n# A\r\n" } },
  { name: "uppercase_extension", expect: true, files: { [MANIFEST]: "{}\n", "adr/README.MD": md("R") } },
  { name: "nomatch_simple_rule", expect: true, files: { [MANIFEST]: "{}\n", ".gitignore": "tmpdir\n", "adr/A.md": md("A") } },
  { name: "global_excludes", expect: false, global: true, files: { [MANIFEST]: "{}\n", "adr/A.md": md("A") } },
  { name: "case_insensitive_rule_vs_path", expect: false, files: { [MANIFEST]: "{}\n", ".gitignore": "ADR\n", "adr/A.md": md("A") } },
  { name: "init_templatedir_config", expect: false, setup: d => git(d, ["config", "init.templateDir", "/nonexistent-template"]), files: { [MANIFEST]: "{}\n", "adr/A.md": md("A") } },
  { name: "includeif_config", expect: false, setup: d => git(d, ["config", "includeIf.gitdir:/nowhere/.path", "/nonexistent-include"]), files: { [MANIFEST]: "{}\n", "adr/A.md": md("A") } },
  { name: "core_symlinks_false", expect: false, setup: d => git(d, ["config", "core.symlinks", "false"]), files: { [MANIFEST]: "{}\n", "adr/A.md": md("A") } },
  { name: "info_attributes_rule", expect: false, setup: d => fs.appendFileSync(path.join(d, ".git", "info", "attributes"), "* text eol=crlf\n"), files: { [MANIFEST]: "{}\n", "adr/A.md": md("A") } },
  { name: "user_attributes_file", expect: false, env: { XDG_CONFIG_HOME: "__USER_ATTR__" }, files: { [MANIFEST]: "{}\n", "adr/A.md": md("A") } },
  { name: "user_ignore_file_xdg", expect: false, env: { XDG_CONFIG_HOME: "__USER_IGNORE__" }, files: { [MANIFEST]: "{}\n", "adr/A.md": md("A") } },
  { name: "template_dir_env", expect: false, env: { GIT_TEMPLATE_DIR: "__TEMPLATE__" }, files: { [MANIFEST]: "{}\n", "adr/A.md": md("A") } },
  { name: "manifest_symlink", expect: false, files: { [MANIFEST]: { link: "adr/A.md" }, "adr/A.md": md("A") } },
  { name: "env_config_excludes_rejected", expect: false, env: { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.excludesFile", GIT_CONFIG_VALUE_0: "/dev/null" }, files: { [MANIFEST]: "{}\n", "adr/A.md": md("A") } },
  { name: "env_config_harmless_allowed", expect: true, env: { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "user.name", GIT_CONFIG_VALUE_0: "x" }, files: { [MANIFEST]: "{}\n", "adr/A.md": md("A") } },
  { name: "env_object_directory_rejected", expect: false, env: { GIT_OBJECT_DIRECTORY: "/nonexistent-objects" }, files: { [MANIFEST]: "{}\n", "adr/A.md": md("A") } },
];

for (const c of CASES) {
  const name = `case ${c.name}`;
  try {
    const { dir, sha } = mkRepo(c.name, c.files, { setup: c.setup });
    const saved = {};
    if (c.env) {
      for (const [k, v] of Object.entries(c.env)) {
        saved[k] = process.env[k];
        let val = v;
        if (v === "__USER_ATTR__") { fs.mkdirSync(path.join(base, "xdg-attr", "git"), { recursive: true }); fs.writeFileSync(path.join(base, "xdg-attr", "git", "attributes"), "* text eol=crlf\n"); val = path.join(base, "xdg-attr"); }
        if (v === "__USER_IGNORE__") { fs.mkdirSync(path.join(base, "xdg-ign", "git"), { recursive: true }); fs.writeFileSync(path.join(base, "xdg-ign", "git", "ignore"), "zzz\n"); val = path.join(base, "xdg-ign"); }
        if (v === "__TEMPLATE__") { fs.mkdirSync(path.join(base, "tpl", "info"), { recursive: true }); fs.writeFileSync(path.join(base, "tpl", "info", "exclude"), "adr/\n"); val = path.join(base, "tpl"); }
        process.env[k] = val;
      }
    }
    const prevGlobal = process.env.GIT_CONFIG_GLOBAL;
    if (c.global) {
      const gc = path.join(base, `gitconfig-${c.name}`);
      fs.writeFileSync(gc, `[core]\n\texcludesFile = ${path.join(base, "global-ignore")}\n`);
      fs.writeFileSync(path.join(base, "global-ignore"), "adr/\n");
      process.env.GIT_CONFIG_GLOBAL = gc;
    }
    try {
      const elig = directReadEligibility(dir, sha);
      assert.equal(elig.ok, c.expect, `eligibility ${elig.ok} (${elig.reasons.join(",")}) != expected ${c.expect}`);
      if (elig.ok) {
        const tree = listTree(dir, sha);
        const direct = createGitSource(dir, sha, tree);
        const ref = referenceSource(dir, sha);
        assert.deepEqual(direct.listMarkdown(), ref.listMarkdown(), "markdown list differs");
        for (const rel of direct.listMarkdown()) {
          assert.equal(direct.readFile(rel), ref.readFile(rel), `bytes differ: ${rel}`);
          assert.equal(ref.isIgnored(rel, () => {}), false, `reference ignores ${rel}`);
        }
        assert.equal(direct.exists(MANIFEST), ref.exists(MANIFEST));
        console.log(`PASS ${name} (직접 읽기 허용, ${direct.listMarkdown().length}개 문서 동일)`);
      } else {
        console.log(`PASS ${name} (직접 읽기 거부: ${elig.reasons.join(",")})`);
      }
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      if (c.global) {
        if (prevGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL;
        else process.env.GIT_CONFIG_GLOBAL = prevGlobal;
      }
    }
  } catch (e) {
    failed += 1;
    console.log(`FAIL ${name}\n${e.stack}`);
  }
}

fs.rmSync(base, { recursive: true, force: true });
if (failed) {
  console.log(`${failed} case(s) failed`);
  process.exit(1);
}
console.log("knowledge git source equivalence tests passed");
