#!/usr/bin/env node
// RPL-604 회귀: 파사드 테스트 픽스처 복사(copyTree)가 server/node_modules 를 복사하지 않는지 확인한다.
// CI 러너가 server/ 의존성을 설치한 뒤에는 server/node_modules 가 약 7,900개 파일이라, fixture마다 통째로 복사하면
// 파일별 300초 제한을 넘긴다(doctor-install·cli 테스트 시간 초과). 제외는 server/node_modules 한 곳뿐이다.
// .github/ci/yaml/node_modules 는 다른 테스트가 쓸 수 있으므로 그대로 복사되어야 한다.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { copyTree } from "./lib/oh-my-ai-cli-test-kit.mjs";

function write(base, rel, text = "{}\n") {
  const file = path.join(base, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

test("copyTree 는 server/node_modules 를 빼고, 다른 하위 node_modules 는 그대로 복사한다", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "copy-tree-"));
  try {
    const src = path.join(tmp, "src");
    const dest = path.join(tmp, "dest");
    write(src, "server/src/app.mjs", "export {};\n");
    write(src, "server/package.json");
    write(src, "server/node_modules/@modelcontextprotocol/sdk/package.json");
    write(src, ".github/ci/yaml/package.json");
    write(src, ".github/ci/yaml/node_modules/yaml/package.json");
    copyTree(src, dest);
    assert.equal(fs.existsSync(path.join(dest, "server", "src", "app.mjs")), true, "server 소스가 복사되지 않았다");
    assert.equal(fs.existsSync(path.join(dest, "server", "node_modules")), false, "server/node_modules 가 복사됐다");
    assert.equal(
      fs.existsSync(path.join(dest, ".github", "ci", "yaml", "node_modules", "yaml", "package.json")),
      true,
      ".github/ci/yaml/node_modules 가 빠졌다(다른 테스트가 필요로 한다)",
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
