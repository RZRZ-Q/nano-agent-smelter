// 构建固定 mu 子集；不读取 checkout、tmp 或网络，不修改上游策略。
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const base = dirname(fileURLToPath(import.meta.url));
const source = join(base, "mu");
const manifest = JSON.parse(readFileSync(join(source, "SOURCE.json"), "utf8"));
const sha256 = (value) => createHash("sha256").update(value).digest("hex");

for (const [name, entry] of Object.entries(manifest.files)) {
  assert.equal(sha256(readFileSync(join(source, name))), entry.vendoredSha256, `固定源码变化：${name}`);
}
for (const entry of [...manifest.patches, manifest.license]) {
  assert.equal(sha256(readFileSync(join(source, entry.path))), entry.sha256, `来源文件变化：${entry.path}`);
}
const writer = readFileSync(join(source, "writer.ts"), "utf8").match(/TEXT_RULES = (.*);$/m);
assert.equal(sha256(JSON.parse(writer[1])), manifest.writer.textSha256, "writer 提示与固定上游不一致");

const files = [...Object.keys(manifest.files), ...manifest.localSources];
for (const name of files) {
  const result = ts.transpileModule(readFileSync(join(source, name), "utf8"), {
    fileName: name,
    reportDiagnostics: true,
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ESNext,
      rewriteRelativeImportExtensions: true,
      newLine: ts.NewLineKind.LineFeed,
    },
  });
  const errors = result.diagnostics.filter((item) => item.category === ts.DiagnosticCategory.Error);
  assert.equal(errors.length, 0, errors.map((item) => ts.flattenDiagnosticMessageText(item.messageText, "\n")).join("\n"));
  const destination = join(base, "lib/mu", name.replace(/\.ts$/, ".js"));
  mkdirSync(dirname(destination), { recursive: true });
  writeFileSync(destination, result.outputText);
}
console.log(`mu ${manifest.commit}: ${Object.keys(manifest.files).length} 个上游文件已验哈希，生成 ${files.length} 个 ESM 文件`);
