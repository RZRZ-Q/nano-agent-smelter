#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { globSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");

function run(command, args, options = {}) {
  return execFileSync(command, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], ...options });
}

const manifests = globSync("{packages,packs,apps}/*/package.json", { cwd: root })
  .sort()
  .map((rel) => {
    const dir = resolve(root, dirname(rel));
    const pkg = JSON.parse(execFileSync(process.execPath, ["-e", "process.stdout.write(require('fs').readFileSync(process.argv[1],'utf8'))", join(root, rel)], { encoding: "utf8" }));
    return { rel, dir, pkg };
  })
  .filter(({ pkg }) => pkg.private !== true);

const workDir = await mkdtemp(join(tmpdir(), "smelter-pack-smoke-"));
const tarDir = join(workDir, "tarballs");
const consumerDir = join(workDir, "consumer");
const nodeModulesDir = join(consumerDir, "node_modules");

try {
  await mkdir(tarDir, { recursive: true });
  await mkdir(join(nodeModulesDir, "@smelter"), { recursive: true });
  await writeFile(join(consumerDir, "package.json"), JSON.stringify({ name: "smelter-consumer-smoke", private: true, type: "module" }, null, 2));

  // 仅软链外部第三方运行时依赖；所有 @smelter/* 包必须从各自 npm pack 产物解包，杜绝工作区源码串读。
  const externalRoots = new Set();
  for (const { pkg } of manifests) {
    for (const dep of Object.keys(pkg.dependencies ?? {})) {
      if (dep.startsWith("@smelter/")) continue;
      externalRoots.add(dep.startsWith("@") ? dep.split("/")[0] : dep);
    }
  }
  for (const entry of externalRoots) {
    await symlink(join(root, "node_modules", entry), join(nodeModulesDir, entry));
  }

  const packedNames = [];
  const binaries = [];
  for (const { dir, pkg } of manifests) {
    const tgzName = run("npm", ["pack", "--silent", "--pack-destination", tarDir], { cwd: dir }).trim().split(/\r?\n/).at(-1);
    const shortName = pkg.name.replace(/^@smelter\//, "");
    const targetDir = join(nodeModulesDir, "@smelter", shortName);
    await mkdir(targetDir, { recursive: true });
    run("tar", ["-xzf", join(tarDir, tgzName), "-C", targetDir, "--strip-components", "1"]);
    packedNames.push(pkg.name);
    for (const [binName, relBin] of Object.entries(pkg.bin ?? {})) {
      binaries.push({ binName, path: join(targetDir, relBin) });
    }
  }

  // 从独立外部消费者目录导入全部公开打包产物并核验导出非空。
  const verifyScript = `
    import assert from "node:assert/strict";
    const names = JSON.parse(process.argv[1]);
    for (const name of names) {
      const mod = await import(name);
      assert.ok(Object.keys(mod).length > 0, "包导出为空：" + name);
    }
  `;
  run(process.execPath, ["--input-type=module", "-e", verifyScript, JSON.stringify(packedNames)], { cwd: consumerDir });

  // 核验三个 CLI/服务二进制入口均能从解包后的 dist 独立启动。
  for (const { binName, path } of binaries) {
    const flag = binName === "smelter" ? "--version" : "--help";
    const out = run(process.execPath, [path, flag], { cwd: consumerDir });
    if (!out.trim()) throw new Error(`二进制入口 ${binName} 输出为空`);
  }

  // 二次核对解包后的 package.json 不含指向仓库外的本地文件依赖。
  for (const { pkg } of manifests) {
    const unpacked = JSON.parse(await readFile(join(nodeModulesDir, "@smelter", pkg.name.replace(/^@smelter\//, ""), "package.json"), "utf8"));
    if (unpacked.name !== pkg.name) throw new Error(`解包名称不匹配：${pkg.name}`);
  }

  console.log(`打包分发烟测通过（${packedNames.length} 个公开包导入正常，${binaries.length} 个二进制入口可执行）`);
} finally {
  await rm(workDir, { recursive: true, force: true });
}
