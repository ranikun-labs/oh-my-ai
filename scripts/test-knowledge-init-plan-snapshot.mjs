#!/usr/bin/env node
// RPL-506 u1a: init 계획 판정 순수 함수(planInitFromSnapshot) 테스트.
// 1) 동등성: 같은 디렉터리 상태에서 fs 기반 planInit 결과 == 메모리 스냅샷 기반 순수 함수 결과 == 분리 전 골든 결과.
// 2) 순수성: 순수 모듈과 그 상대 import 전체가 외부 패키지·node 내장(fs·child_process·net·http 등)을 import 하지 않는다(정적 검사).
// 3) 계약(docs/architecture/knowledge-mcp-tools.md §5.2): 행동 종류는 create·exists·manual 뿐,
//    기존 파일을 create 로 덮어쓰지 않고, README 첫 줄이 맞지 않으면 manual 로만 남긴다(README 덮어쓰기 0).
// 모든 대상은 임시 디렉터리다. 실제 docs 레포는 건드리지 않는다.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const LIB = path.join(repoRoot, "scripts", "lib");
const knowledge = await import(pathToFileURL(path.join(LIB, "knowledge.mjs")).href);
// 순수 모듈은 이 작업에서 새로 만든다. 로드 실패는 테스트 실패로 드러낸다(파일 전체를 죽이지 않는다).
const pure = await import(pathToFileURL(path.join(LIB, "knowledge-init-plan.mjs")).href).catch(e => ({ loadError: e }));
const { bodyAfterFrontmatter } = await import(pathToFileURL(path.join(LIB, "knowledge-core.mjs")).href);

const WORK = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "knowledge-init-plan-test-")));
let failed = 0;

const README_OK = "이 레포는 demo의 정본 spec이다.\n\n# demo\n";
const fm = (id, type = "adr", status = "accepted") =>
  `---\nid: ${id}\ntype: ${type}\nstatus: ${status}\nowner: x\nsupersedes: []\n---\n\n# ${id}\n`;

// 하나의 표가 fs 픽스처와 메모리 스냅샷을 동시에 만든다(두 경로가 같은 상태를 보게 한다).
//   git: git init 여부(false면 .gitignore 확인 경고 경로) · dirs: 빈 폴더 · files: 내용 · symlinks: 링크 대상 문자열
//   notDir: root 자체가 파일 · missingRoot: root 없음
const SCENARIOS = [
  { name: "empty-git", git: true },
  { name: "partial-adr-readme-ok", git: true, dirs: ["docs/adr"], files: { "README.md": README_OK } },
  { name: "flat-decision-log-readme-manual", git: true, dirs: ["adr", "history"], files: { "decision-log.md": "# log\n", "README.md": "# 제목만\n" } },
  {
    name: "full-with-manifest-and-template",
    git: true,
    dirs: ["docs/adr", "docs/decisions", "docs/history", "templates"],
    files: { "README.md": README_OK, "templates/knowledge-frontmatter.md": "template\n", "knowledge-manifest.json": "{}\n", "docs/adr/ADR-0001.md": fm("ADR-0001") },
  },
  { name: "frontmatter-before-readme-line", git: true, files: { "README.md": "---\ntitle: r\n---\n\n이 레포는 demo의 정본 spec이다\n" } },
  { name: "unlisted-doc-manifest-exists", git: true, dirs: ["docs/adr"], files: { "knowledge-manifest.json": "{}\n", "docs/adr/notes.md": "# no id\n" } },
  { name: "duplicate-id-structure-error", git: true, dirs: ["docs/adr", "docs/decisions"], files: { "docs/adr/a.md": fm("ADR-0001"), "docs/decisions/b.md": fm("ADR-0001", "decision") } },
  { name: "symlinked-slot-not-dir", git: true, symlinks: { adr: "elsewhere" }, files: { "README.md": README_OK } },
  { name: "non-git-ignore-warning", git: false, dirs: ["docs/adr"], files: { "docs/adr/ADR-0001.md": fm("ADR-0001") } },
  { name: "root-not-directory", notDir: true },
  { name: "root-missing", missingRoot: true },
];

const sha = s => crypto.createHash("sha256").update(s).digest("hex");

// fs 픽스처 생성. 루트는 WORK 아래 같은 이름의 경로다.
function materialize(scn) {
  const root = path.join(WORK, scn.name);
  // 같은 시나리오를 두 번 만들 수 있으므로(fs 비교 테스트 여러 개) 매번 비우고 새로 만든다.
  fs.rmSync(root, { recursive: true, force: true });
  if (scn.missingRoot) return root;
  if (scn.notDir) {
    fs.writeFileSync(root, "not a dir\n");
    return root;
  }
  fs.mkdirSync(root, { recursive: true });
  if (scn.git) assert.equal(spawnSync("git", ["init", "-q", root], { encoding: "utf8" }).status, 0);
  for (const d of scn.dirs ?? []) fs.mkdirSync(path.join(root, d), { recursive: true });
  for (const [rel, content] of Object.entries(scn.files ?? {})) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), content);
  }
  for (const [rel, target] of Object.entries(scn.symlinks ?? {})) fs.symlinkSync(target, path.join(root, rel));
  return root;
}

// 메모리 스냅샷: lstat 종류 맵 + knowledge-core 원천 인터페이스. 파일 시스템을 읽지 않는다.
function memorySnapshot(scn) {
  const root = path.join(WORK, scn.name);
  const kinds = {};
  if (scn.missingRoot) return { root, label: root, repoName: scn.name, kinds, source: null };
  if (scn.notDir) kinds["."] = "file";
  else {
    kinds["."] = "dir";
    const put = (rel, kind) => {
      const parts = rel.split("/");
      for (let i = 1; i < parts.length; i++) kinds[parts.slice(0, i).join("/")] ??= "dir";
      kinds[rel] = kind;
    };
    for (const d of scn.dirs ?? []) put(d, "dir");
    for (const rel of Object.keys(scn.files ?? {})) put(rel, "file");
    for (const rel of Object.keys(scn.symlinks ?? {})) put(rel, "symlink");
  }
  const files = scn.files ?? {};
  const SKIP = new Set([".git", "node_modules", "source-inputs", "templates", ".github"]);
  const all = Object.keys(files)
    .filter(rel => rel.toLowerCase().endsWith(".md") && !rel.split("/").slice(0, -1).some(seg => SKIP.has(seg)))
    .sort();
  let warned = false;
  const source = {
    listMarkdown: () => all.slice(),
    readFile(rel) {
      if (!(rel in files)) throw new Error(`ENOENT ${rel}`);
      return files[rel];
    },
    exists: rel => rel in files,
    isIgnored(_rel, report) {
      // fs 원천과 같은 규칙: git 아님 + 후보가 있으면 경고 한 번, 어떤 것도 무시하지 않는다.
      if (!warned && all.length > 0 && !scn.git) report(null, "not a git work tree: .gitignore filtering skipped");
      warned = true;
      return false;
    },
  };
  return { root, label: root, repoName: scn.name, kinds, source };
}

// 골든 비교용 정규화: 임시 경로 제거, create 본문은 해시로 바꾼다(골든 파일을 짧게 유지).
function normalize(result) {
  const actions = result.actions.map(a => {
    const { content, ...rest } = a;
    return content === undefined ? rest : { ...rest, content_sha256: sha(content), content_bytes: Buffer.byteLength(content) };
  });
  return JSON.parse(JSON.stringify({ ...result, actions }).split(WORK).join("<WORK>"));
}

// 분리 전(origin/dev, fcd46127) planInit 출력을 골든으로 고정한다. 시나리오 표와 같은 픽스처로 생성했고 결정적이다(2회 확인).
const GOLDEN = {
  "empty-git": {
    "root": "<WORK>/empty-git",
    "actions": [
      {
        "kind": "exists",
        "path": ".",
        "note": "정본: 현재 위치 유지 (이동하지 않음)"
      },
      {
        "kind": "create",
        "path": "adr/README.md",
        "note": "adr 칸 신설",
        "content_sha256": "8d534374dacf382f56c203f96249f6a419a3bda073689b96f672c8ee1f12ce4b",
        "content_bytes": 176
      },
      {
        "kind": "create",
        "path": "decisions/README.md",
        "note": "decisions 칸 신설",
        "content_sha256": "bdd372c90d6a8568daeb55eefe3eb9703ec07b2d775d064f083205ca36751598",
        "content_bytes": 121
      },
      {
        "kind": "create",
        "path": "history/README.md",
        "note": "history 칸 신설",
        "content_sha256": "bc0f6e238315d01a7435a05ca9a13eb545c985a273e35c36d2257d39203511dc",
        "content_bytes": 55
      },
      {
        "kind": "create",
        "path": "README.md",
        "note": "README 첫 줄 안내",
        "content_sha256": "02f758b1d35bbb29df966f1fb66dadf7f4b72c10b361bdb8e5ba31883cb08738",
        "content_bytes": 165
      },
      {
        "kind": "create",
        "path": "templates/knowledge-frontmatter.md",
        "note": "머리말 템플릿",
        "content_sha256": "37e1a26a89b355d3bd7707396df9bd18dee984d1896f154994e96a2d84d47934",
        "content_bytes": 785
      },
      {
        "kind": "create",
        "path": "knowledge-manifest.json",
        "note": "문서 목록 (0건)",
        "content_sha256": "8ec9c6bffb15f40456aa19f7e2087e5e0aba814f9014ee4a6d92ab66a476d056",
        "content_bytes": 183
      }
    ],
    "errors": [],
    "warnings": [],
    "coverage": {
      "candidates": 0,
      "listed": 0,
      "from_frontmatter": 0,
      "from_meta_table": 0,
      "from_filename": 0,
      "ignored": 0,
      "internal": 0,
      "unlisted": {
        "unlisted_no_id": 0,
        "index_readme": 0,
        "internal": 0,
        "ignored": 0,
        "invalid_id": 0
      }
    }
  },
  "partial-adr-readme-ok": {
    "root": "<WORK>/partial-adr-readme-ok",
    "actions": [
      {
        "kind": "exists",
        "path": ".",
        "note": "정본: 현재 위치 유지 (이동하지 않음)"
      },
      {
        "kind": "exists",
        "path": "docs/adr/",
        "note": "adr 칸: 기존 폴더 사용"
      },
      {
        "kind": "create",
        "path": "docs/decisions/README.md",
        "note": "decisions 칸 신설",
        "content_sha256": "bdd372c90d6a8568daeb55eefe3eb9703ec07b2d775d064f083205ca36751598",
        "content_bytes": 121
      },
      {
        "kind": "create",
        "path": "docs/history/README.md",
        "note": "history 칸 신설",
        "content_sha256": "bc0f6e238315d01a7435a05ca9a13eb545c985a273e35c36d2257d39203511dc",
        "content_bytes": 55
      },
      {
        "kind": "exists",
        "path": "README.md",
        "note": "README 첫 줄 안내 있음"
      },
      {
        "kind": "create",
        "path": "templates/knowledge-frontmatter.md",
        "note": "머리말 템플릿",
        "content_sha256": "37e1a26a89b355d3bd7707396df9bd18dee984d1896f154994e96a2d84d47934",
        "content_bytes": 785
      },
      {
        "kind": "create",
        "path": "knowledge-manifest.json",
        "note": "문서 목록 (0건)",
        "content_sha256": "8ec9c6bffb15f40456aa19f7e2087e5e0aba814f9014ee4a6d92ab66a476d056",
        "content_bytes": 183
      }
    ],
    "errors": [],
    "warnings": [],
    "coverage": {
      "candidates": 1,
      "listed": 0,
      "from_frontmatter": 0,
      "from_meta_table": 0,
      "from_filename": 0,
      "ignored": 0,
      "internal": 0,
      "unlisted": {
        "unlisted_no_id": 1,
        "index_readme": 0,
        "internal": 0,
        "ignored": 0,
        "invalid_id": 0
      }
    }
  },
  "flat-decision-log-readme-manual": {
    "root": "<WORK>/flat-decision-log-readme-manual",
    "actions": [
      {
        "kind": "exists",
        "path": ".",
        "note": "정본: 현재 위치 유지 (이동하지 않음)"
      },
      {
        "kind": "exists",
        "path": "adr/",
        "note": "adr 칸: 기존 폴더 사용"
      },
      {
        "kind": "exists",
        "path": "decision-log.md",
        "note": "decisions 칸: 기존 decision-log.md 사용"
      },
      {
        "kind": "exists",
        "path": "history/",
        "note": "history 칸: 기존 폴더 사용"
      },
      {
        "kind": "manual",
        "path": "README.md",
        "note": "첫 줄에 \"이 레포는 <제품>의 정본 spec이다.\" 추가 필요 (덮어쓰지 않음)"
      },
      {
        "kind": "create",
        "path": "templates/knowledge-frontmatter.md",
        "note": "머리말 템플릿",
        "content_sha256": "37e1a26a89b355d3bd7707396df9bd18dee984d1896f154994e96a2d84d47934",
        "content_bytes": 785
      },
      {
        "kind": "create",
        "path": "knowledge-manifest.json",
        "note": "문서 목록 (1건)",
        "content_sha256": "fe45b5d788fdf797921ae755f6b17372364f110ffb831c8105f3f0ec44006694",
        "content_bytes": 409
      }
    ],
    "errors": [],
    "warnings": [],
    "coverage": {
      "candidates": 2,
      "listed": 1,
      "from_frontmatter": 0,
      "from_meta_table": 0,
      "from_filename": 1,
      "ignored": 0,
      "internal": 0,
      "unlisted": {
        "unlisted_no_id": 1,
        "index_readme": 0,
        "internal": 0,
        "ignored": 0,
        "invalid_id": 0
      }
    }
  },
  "full-with-manifest-and-template": {
    "root": "<WORK>/full-with-manifest-and-template",
    "actions": [
      {
        "kind": "exists",
        "path": ".",
        "note": "정본: 현재 위치 유지 (이동하지 않음)"
      },
      {
        "kind": "exists",
        "path": "docs/adr/",
        "note": "adr 칸: 기존 폴더 사용"
      },
      {
        "kind": "exists",
        "path": "docs/decisions/",
        "note": "decisions 칸: 기존 폴더 사용"
      },
      {
        "kind": "exists",
        "path": "docs/history/",
        "note": "history 칸: 기존 폴더 사용"
      },
      {
        "kind": "exists",
        "path": "README.md",
        "note": "README 첫 줄 안내 있음"
      },
      {
        "kind": "exists",
        "path": "templates/knowledge-frontmatter.md",
        "note": "머리말 템플릿 있음"
      },
      {
        "kind": "exists",
        "path": "knowledge-manifest.json",
        "note": "문서 목록 있음 (갱신은 knowledge manifest --apply)"
      }
    ],
    "errors": [],
    "warnings": [],
    "coverage": {
      "candidates": 2,
      "listed": 1,
      "from_frontmatter": 1,
      "from_meta_table": 0,
      "from_filename": 0,
      "ignored": 0,
      "internal": 0,
      "unlisted": {
        "unlisted_no_id": 1,
        "index_readme": 0,
        "internal": 0,
        "ignored": 0,
        "invalid_id": 0
      }
    }
  },
  "frontmatter-before-readme-line": {
    "root": "<WORK>/frontmatter-before-readme-line",
    "actions": [
      {
        "kind": "exists",
        "path": ".",
        "note": "정본: 현재 위치 유지 (이동하지 않음)"
      },
      {
        "kind": "create",
        "path": "adr/README.md",
        "note": "adr 칸 신설",
        "content_sha256": "8d534374dacf382f56c203f96249f6a419a3bda073689b96f672c8ee1f12ce4b",
        "content_bytes": 176
      },
      {
        "kind": "create",
        "path": "decisions/README.md",
        "note": "decisions 칸 신설",
        "content_sha256": "bdd372c90d6a8568daeb55eefe3eb9703ec07b2d775d064f083205ca36751598",
        "content_bytes": 121
      },
      {
        "kind": "create",
        "path": "history/README.md",
        "note": "history 칸 신설",
        "content_sha256": "bc0f6e238315d01a7435a05ca9a13eb545c985a273e35c36d2257d39203511dc",
        "content_bytes": 55
      },
      {
        "kind": "exists",
        "path": "README.md",
        "note": "README 첫 줄 안내 있음"
      },
      {
        "kind": "create",
        "path": "templates/knowledge-frontmatter.md",
        "note": "머리말 템플릿",
        "content_sha256": "37e1a26a89b355d3bd7707396df9bd18dee984d1896f154994e96a2d84d47934",
        "content_bytes": 785
      },
      {
        "kind": "create",
        "path": "knowledge-manifest.json",
        "note": "문서 목록 (0건)",
        "content_sha256": "8ec9c6bffb15f40456aa19f7e2087e5e0aba814f9014ee4a6d92ab66a476d056",
        "content_bytes": 183
      }
    ],
    "errors": [],
    "warnings": [],
    "coverage": {
      "candidates": 1,
      "listed": 0,
      "from_frontmatter": 0,
      "from_meta_table": 0,
      "from_filename": 0,
      "ignored": 0,
      "internal": 0,
      "unlisted": {
        "unlisted_no_id": 1,
        "index_readme": 0,
        "internal": 0,
        "ignored": 0,
        "invalid_id": 0
      }
    }
  },
  "unlisted-doc-manifest-exists": {
    "root": "<WORK>/unlisted-doc-manifest-exists",
    "actions": [
      {
        "kind": "exists",
        "path": ".",
        "note": "정본: 현재 위치 유지 (이동하지 않음)"
      },
      {
        "kind": "exists",
        "path": "docs/adr/",
        "note": "adr 칸: 기존 폴더 사용"
      },
      {
        "kind": "create",
        "path": "docs/decisions/README.md",
        "note": "decisions 칸 신설",
        "content_sha256": "bdd372c90d6a8568daeb55eefe3eb9703ec07b2d775d064f083205ca36751598",
        "content_bytes": 121
      },
      {
        "kind": "create",
        "path": "docs/history/README.md",
        "note": "history 칸 신설",
        "content_sha256": "bc0f6e238315d01a7435a05ca9a13eb545c985a273e35c36d2257d39203511dc",
        "content_bytes": 55
      },
      {
        "kind": "create",
        "path": "README.md",
        "note": "README 첫 줄 안내",
        "content_sha256": "310f7a0dff010bc3491710fb24a107b26aeea0b5f9b967f3a8b036d3ea460166",
        "content_bytes": 203
      },
      {
        "kind": "create",
        "path": "templates/knowledge-frontmatter.md",
        "note": "머리말 템플릿",
        "content_sha256": "37e1a26a89b355d3bd7707396df9bd18dee984d1896f154994e96a2d84d47934",
        "content_bytes": 785
      },
      {
        "kind": "exists",
        "path": "knowledge-manifest.json",
        "note": "문서 목록 있음 (갱신은 knowledge manifest --apply)"
      }
    ],
    "errors": [],
    "warnings": [],
    "coverage": {
      "candidates": 1,
      "listed": 1,
      "from_frontmatter": 0,
      "from_meta_table": 0,
      "from_filename": 1,
      "ignored": 0,
      "internal": 0,
      "unlisted": {
        "unlisted_no_id": 0,
        "index_readme": 0,
        "internal": 0,
        "ignored": 0,
        "invalid_id": 0
      }
    }
  },
  "duplicate-id-structure-error": {
    "root": "<WORK>/duplicate-id-structure-error",
    "actions": [
      {
        "kind": "exists",
        "path": ".",
        "note": "정본: 현재 위치 유지 (이동하지 않음)"
      },
      {
        "kind": "exists",
        "path": "docs/adr/",
        "note": "adr 칸: 기존 폴더 사용"
      },
      {
        "kind": "exists",
        "path": "docs/decisions/",
        "note": "decisions 칸: 기존 폴더 사용"
      },
      {
        "kind": "create",
        "path": "docs/history/README.md",
        "note": "history 칸 신설",
        "content_sha256": "bc0f6e238315d01a7435a05ca9a13eb545c985a273e35c36d2257d39203511dc",
        "content_bytes": 55
      },
      {
        "kind": "create",
        "path": "README.md",
        "note": "README 첫 줄 안내",
        "content_sha256": "804aab56e53be59670db69da1166d8166dcd703f4277814137182a3688555c2b",
        "content_bytes": 203
      },
      {
        "kind": "create",
        "path": "templates/knowledge-frontmatter.md",
        "note": "머리말 템플릿",
        "content_sha256": "37e1a26a89b355d3bd7707396df9bd18dee984d1896f154994e96a2d84d47934",
        "content_bytes": 785
      },
      {
        "kind": "manual",
        "path": "knowledge-manifest.json",
        "note": "구조 오류 1건으로 목록 생성 보류 (knowledge check 참고)"
      }
    ],
    "errors": [],
    "warnings": [],
    "coverage": {
      "candidates": 2,
      "listed": 2,
      "from_frontmatter": 2,
      "from_meta_table": 0,
      "from_filename": 0,
      "ignored": 0,
      "internal": 0,
      "unlisted": {
        "unlisted_no_id": 0,
        "index_readme": 0,
        "internal": 0,
        "ignored": 0,
        "invalid_id": 0
      }
    }
  },
  "symlinked-slot-not-dir": {
    "root": "<WORK>/symlinked-slot-not-dir",
    "actions": [
      {
        "kind": "exists",
        "path": ".",
        "note": "정본: 현재 위치 유지 (이동하지 않음)"
      },
      {
        "kind": "create",
        "path": "adr/README.md",
        "note": "adr 칸 신설",
        "content_sha256": "8d534374dacf382f56c203f96249f6a419a3bda073689b96f672c8ee1f12ce4b",
        "content_bytes": 176
      },
      {
        "kind": "create",
        "path": "decisions/README.md",
        "note": "decisions 칸 신설",
        "content_sha256": "bdd372c90d6a8568daeb55eefe3eb9703ec07b2d775d064f083205ca36751598",
        "content_bytes": 121
      },
      {
        "kind": "create",
        "path": "history/README.md",
        "note": "history 칸 신설",
        "content_sha256": "bc0f6e238315d01a7435a05ca9a13eb545c985a273e35c36d2257d39203511dc",
        "content_bytes": 55
      },
      {
        "kind": "exists",
        "path": "README.md",
        "note": "README 첫 줄 안내 있음"
      },
      {
        "kind": "create",
        "path": "templates/knowledge-frontmatter.md",
        "note": "머리말 템플릿",
        "content_sha256": "37e1a26a89b355d3bd7707396df9bd18dee984d1896f154994e96a2d84d47934",
        "content_bytes": 785
      },
      {
        "kind": "create",
        "path": "knowledge-manifest.json",
        "note": "문서 목록 (0건)",
        "content_sha256": "8ec9c6bffb15f40456aa19f7e2087e5e0aba814f9014ee4a6d92ab66a476d056",
        "content_bytes": 183
      }
    ],
    "errors": [],
    "warnings": [],
    "coverage": {
      "candidates": 1,
      "listed": 0,
      "from_frontmatter": 0,
      "from_meta_table": 0,
      "from_filename": 0,
      "ignored": 0,
      "internal": 0,
      "unlisted": {
        "unlisted_no_id": 1,
        "index_readme": 0,
        "internal": 0,
        "ignored": 0,
        "invalid_id": 0
      }
    }
  },
  "non-git-ignore-warning": {
    "root": "<WORK>/non-git-ignore-warning",
    "actions": [
      {
        "kind": "exists",
        "path": ".",
        "note": "정본: 현재 위치 유지 (이동하지 않음)"
      },
      {
        "kind": "exists",
        "path": "docs/adr/",
        "note": "adr 칸: 기존 폴더 사용"
      },
      {
        "kind": "create",
        "path": "docs/decisions/README.md",
        "note": "decisions 칸 신설",
        "content_sha256": "bdd372c90d6a8568daeb55eefe3eb9703ec07b2d775d064f083205ca36751598",
        "content_bytes": 121
      },
      {
        "kind": "create",
        "path": "docs/history/README.md",
        "note": "history 칸 신설",
        "content_sha256": "bc0f6e238315d01a7435a05ca9a13eb545c985a273e35c36d2257d39203511dc",
        "content_bytes": 55
      },
      {
        "kind": "create",
        "path": "README.md",
        "note": "README 첫 줄 안내",
        "content_sha256": "5b7ac6e056949bd463cc2e0dd79fb8e817ff5cb0d2193aad5186cef9c4294d75",
        "content_bytes": 191
      },
      {
        "kind": "create",
        "path": "templates/knowledge-frontmatter.md",
        "note": "머리말 템플릿",
        "content_sha256": "37e1a26a89b355d3bd7707396df9bd18dee984d1896f154994e96a2d84d47934",
        "content_bytes": 785
      },
      {
        "kind": "create",
        "path": "knowledge-manifest.json",
        "note": "문서 목록 (1건)",
        "content_sha256": "7631c257f29d22386d5c09edea0c91ac9916fe911b6a69d711b7d68920ffa57e",
        "content_bytes": 413
      }
    ],
    "errors": [],
    "warnings": [
      "not a git work tree: .gitignore filtering skipped"
    ],
    "coverage": {
      "candidates": 1,
      "listed": 1,
      "from_frontmatter": 1,
      "from_meta_table": 0,
      "from_filename": 0,
      "ignored": 0,
      "internal": 0,
      "unlisted": {
        "unlisted_no_id": 0,
        "index_readme": 0,
        "internal": 0,
        "ignored": 0,
        "invalid_id": 0
      }
    }
  },
  "root-not-directory": {
    "root": "<WORK>/root-not-directory",
    "actions": [],
    "errors": [
      "not a directory: <WORK>/root-not-directory"
    ],
    "warnings": []
  },
  "root-missing": {
    "root": "<WORK>/root-missing",
    "actions": [],
    "errors": [
      "not a directory: <WORK>/root-missing"
    ],
    "warnings": []
  }
};


function test(name, fn) {
  try {
    fn();
    console.log(`PASS ${name}`);
  } catch (e) {
    failed += 1;
    console.log(`FAIL ${name}\n${e.message.split("\n").slice(0, 12).join("\n")}`);
  }
}

const needPure = () => {
  if (pure.loadError) throw new Error(`순수 모듈 로드 실패: ${pure.loadError.message}`);
};

// ---- 1) 동등성 ----
for (const scn of SCENARIOS) {
  test(`동등성: fs 기반 planInit == 분리 전 골든 [${scn.name}]`, () => {
    const fsRoot = materialize(scn);
    assert.deepStrictEqual(normalize(knowledge.planInit(fsRoot)), GOLDEN[scn.name]);
  });
}

for (const scn of SCENARIOS) {
  test(`동등성: 메모리 스냅샷 순수 함수 == 분리 전 골든 [${scn.name}]`, () => {
    needPure();
    assert.deepStrictEqual(normalize(pure.planInitFromSnapshot(memorySnapshot(scn))), GOLDEN[scn.name]);
  });
}

for (const scn of SCENARIOS) {
  test(`동등성: 메모리 스냅샷 순수 함수 == fs 기반 planInit [${scn.name}]`, () => {
    needPure();
    const fsRoot = materialize(scn);
    assert.deepStrictEqual(normalize(pure.planInitFromSnapshot(memorySnapshot(scn))), normalize(knowledge.planInit(fsRoot)));
  });
}

test("동등성: FRONTMATTER_TEMPLATE 공개 값 유지(knowledge.mjs 재내보내기)", () => {
  needPure();
  assert.equal(knowledge.FRONTMATTER_TEMPLATE, pure.FRONTMATTER_TEMPLATE);
});

// ---- 2) 순수성(정적 검사) ----
// 순수 모듈과 그 상대 import 전체를 따라가며 검사한다. 비상대 import(패키지·node 내장)는 모두 위반이다.
test("순수성: 순수 모듈 import 전체가 fs·child_process·net·http 등을 쓰지 않음", () => {
  const entry = path.join(LIB, "knowledge-init-plan.mjs");
  const seen = new Set();
  const queue = [entry];
  const violations = [];
  while (queue.length) {
    const file = queue.pop();
    if (seen.has(file)) continue;
    seen.add(file);
    const src = fs.readFileSync(file, "utf8");
    const re = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+|\brequire\s*\(\s*)["']([^"']+)["']/g;
    let m;
    while ((m = re.exec(src))) {
      const spec = m[1];
      if (spec.startsWith(".")) queue.push(path.resolve(path.dirname(file), spec));
      else violations.push(`${path.relative(repoRoot, file)} -> ${spec}`);
    }
    if (/\bfetch\s*\(|\bprocess\.binding\b|\bglobalThis\.process\b/.test(src)) violations.push(`${path.relative(repoRoot, file)} -> 전역 I/O 사용`);
  }
  assert.deepStrictEqual(violations, []);
  assert.ok(seen.size >= 2, "상대 import 추적이 동작해야 한다(knowledge-core 포함)");
});

// ---- 3) 계약 (§5.2) ----
const KINDS = new Set(["create", "exists", "manual"]);
for (const scn of SCENARIOS.filter(s => !s.missingRoot && !s.notDir)) {
  test(`계약: 행동 종류·덮어쓰기 0·README 보존 [${scn.name}]`, () => {
    needPure();
    const snap = memorySnapshot(scn);
    const plan = pure.planInitFromSnapshot(snap);
    for (const a of plan.actions) assert.ok(KINDS.has(a.kind), `알 수 없는 종류 ${a.kind}`);
    for (const a of plan.actions.filter(x => x.kind === "create")) {
      assert.equal(snap.kinds[a.path], undefined, `존재하는 경로를 create 로 덮어쓰려 함: ${a.path}`);
    }
    const readme = scn.files?.["README.md"];
    if (readme !== undefined) {
      assert.ok(!plan.actions.some(a => a.kind === "create" && a.path === "README.md"), "README 가 있으면 create 금지");
      // 기대값은 분리 전 규칙(머리말 뒤 첫 비어 있지 않은 줄 + 정규식)을 그대로 적는다.
      const first = bodyAfterFrontmatter(readme).find(l => l.trim()) ?? "";
      const ok = /^이 레포는 .+의 정본 spec이다\.?$/.test(first.trim());
      const readmeAction = plan.actions.find(a => a.path === "README.md");
      assert.equal(readmeAction?.kind, ok ? "exists" : "manual", "README 첫 줄 불일치는 manual(덮어쓰기 없음)");
    }
  });
}

// 실행 중 파일이 바뀌지 않는다는 확인: 순수 함수는 쓰기 메서드가 없는 원천만 받는다.
test("계약: 순수 함수는 쓰기 없이 계획만 만든다(스냅샷 원천 변경 없음)", () => {
  needPure();
  const scn = SCENARIOS.find(s => s.name === "partial-adr-readme-ok");
  const snap = memorySnapshot(scn);
  const before = JSON.stringify(snap.kinds);
  pure.planInitFromSnapshot(snap);
  assert.equal(JSON.stringify(snap.kinds), before);
});

fs.rmSync(WORK, { recursive: true, force: true });
if (failed > 0) {
  console.log(`\n${failed} test(s) failed`);
  process.exit(1);
}
console.log("\nknowledge init plan snapshot tests passed");
