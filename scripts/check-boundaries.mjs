#!/usr/bin/env node
import { readdir, readFile } from "node:fs/promises";
import { dirname, extname, join, relative, resolve, sep } from "node:path";
import ts from "typescript";

const root = resolve(import.meta.dirname, "..");
const ignoredDirs = new Set([".git", "node_modules", "dist", "tmp", "__pycache__"]);
const textExts = new Set([".ts", ".mts", ".js", ".mjs", ".cjs", ".json", ".jsonl", ".md", ".py", ".yml", ".yaml", ".html", ".css", ".txt", ".patch", ".sh"]);
const kernelSrcDir = join(root, "packages/kernel/src");
const coreSrcDir = join(root, "packages/core/src");
const runtimePkgMatch = /^packages\/(models|resources|tools)\/src\/.+\.ts$/;
const packSrcMatch = /^packs\/([^/]+)\/src\/.+\.ts$/;
const appPackages = new Set(["@smelter/cli", "@smelter/gateway", "@smelter/inspect"]);

const forbiddenPatterns = [
  { label: "personal-home-path", regex: /\/Users\/[a-zA-Z0-9._-]+\// },
  { label: "private-feishu-ref", regex: /飞书|feishu\.cn|lark-cli/i },
  { label: "private-repo-ref", regex: /\bRZ-Q\/|llm_course|local-credentials\.md/i },
  { label: "api-key-leak", regex: /\b(?:sk-[a-zA-Z0-9]{20,}|sk-or-v1-[a-zA-Z0-9]{20,}|ghp_[a-zA-Z0-9]{20,})\b/ },
];

async function walk(dir, out = []) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (ignoredDirs.has(entry.name)) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) await walk(full, out);
    else out.push(full);
  }
  return out;
}

function insideDir(baseDir, candidatePath) {
  const rel = relative(baseDir, candidatePath);
  return rel !== "" && !rel.startsWith("..") && !rel.startsWith(sep);
}

/** 使用 TypeScript AST 提取静态导入、重导出、副作用导入、动态 import() 与 require()。 */
function extractModuleReferences(filePath, content) {
  const sf = ts.createSourceFile(filePath, content, ts.ScriptTarget.ESNext, true, ts.ScriptKind.TS);
  const refs = [];
  let hasDynamicNonLiteral = false;

  function visit(node) {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      if (node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
        refs.push(node.moduleSpecifier.text);
      }
    } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
      if (ts.isStringLiteral(node.moduleReference.expression)) {
        refs.push(node.moduleReference.expression.text);
      }
    } else if (ts.isCallExpression(node)) {
      const isDynamicImport = node.expression.kind === ts.SyntaxKind.ImportKeyword;
      const isCreateRequire = ts.isIdentifier(node.expression) && node.expression.text === "createRequire";
      if (isDynamicImport) {
        const arg = node.arguments[0];
        if (arg && ts.isStringLiteralLike(arg)) refs.push(arg.text);
        else hasDynamicNonLiteral = true;
      } else if (isCreateRequire) {
        hasDynamicNonLiteral = true;
      }
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) && ts.isStringLiteral(node.argument.literal)) {
      refs.push(node.argument.literal.text);
    }
    ts.forEachChild(node, visit);
  }
  visit(sf);
  return { refs, hasDynamicNonLiteral };
}

const errors = [];

// 1. Kernel 零依赖边界核查
const kernelPkg = JSON.parse(await readFile(join(root, "packages/kernel/package.json"), "utf8"));
if (kernelPkg.dependencies && Object.keys(kernelPkg.dependencies).length > 0) {
  errors.push(`packages/kernel 不允许声明运行时 dependencies: ${Object.keys(kernelPkg.dependencies).join(", ")}`);
}
const kernelTsconfig = JSON.parse(await readFile(join(root, "packages/kernel/tsconfig.json"), "utf8"));
if (kernelTsconfig.references && kernelTsconfig.references.length > 0) {
  errors.push("packages/kernel 不允许声明任何 tsconfig references");
}

// 2. 全仓安全红线 + AST 级包边界核查
const files = await walk(root);
for (const file of files) {
  const rel = relative(root, file);
  if (rel === "scripts/check-boundaries.mjs") continue;
  if (!textExts.has(extname(file))) continue;
  const content = await readFile(file, "utf8");
  for (const rule of forbiddenPatterns) {
    if (rule.regex.test(content)) {
      errors.push(`[${rule.label}] 禁止内容命中: ${rel}`);
    }
  }
  if (rel.startsWith("packages/kernel/src/") && rel.endsWith(".ts")) {
    const { refs, hasDynamicNonLiteral } = extractModuleReferences(file, content);
    if (hasDynamicNonLiteral) errors.push(`packages/kernel 禁止动态非常量导入: ${rel}`);
    for (const spec of refs) {
      if (!spec.startsWith(".")) {
        errors.push(`packages/kernel 禁止外部导入 (${spec}): ${rel}`);
      } else {
        const target = resolve(dirname(file), spec);
        if (!insideDir(kernelSrcDir, target)) {
          errors.push(`packages/kernel 禁止相对路径越界导入 (${spec}): ${rel}`);
        }
      }
    }
  }
  if (rel.startsWith("packages/core/src/") && rel.endsWith(".ts")) {
    const { refs, hasDynamicNonLiteral } = extractModuleReferences(file, content);
    if (hasDynamicNonLiteral) errors.push(`packages/core 禁止动态非常量导入: ${rel}`);
    for (const spec of refs) {
      if (spec.startsWith(".")) {
        const target = resolve(dirname(file), spec);
        if (!insideDir(coreSrcDir, target)) {
          errors.push(`packages/core 禁止相对路径越界导入 (${spec}): ${rel}`);
        }
      } else if (
        spec.startsWith("@smelter/pack-") ||
        appPackages.has(spec) ||
        spec.startsWith("@smelter/models") ||
        spec.startsWith("@smelter/resources") ||
        spec.startsWith("@smelter/tools")
      ) {
        errors.push(`packages/core 禁止反向导入上层包 (${spec}): ${rel}`);
      }
    }
  }
  const runtimeMatch = runtimePkgMatch.exec(rel);
  if (runtimeMatch) {
    const pkgDir = join(root, "packages", runtimeMatch[1], "src");
    const { refs, hasDynamicNonLiteral } = extractModuleReferences(file, content);
    if (hasDynamicNonLiteral) errors.push(`packages/${runtimeMatch[1]} 禁止动态非常量导入: ${rel}`);
    for (const spec of refs) {
      if (spec.startsWith(".")) {
        const target = resolve(dirname(file), spec);
        if (!insideDir(pkgDir, target)) {
          errors.push(`packages/${runtimeMatch[1]} 禁止相对路径越界导入 (${spec}): ${rel}`);
        }
      } else if (spec.startsWith("@smelter/pack-") || appPackages.has(spec)) {
        errors.push(`packages/${runtimeMatch[1]} 禁止反向导入上层包 (${spec}): ${rel}`);
      }
    }
  }
  const packMatch = packSrcMatch.exec(rel);
  if (packMatch) {
    const packDir = join(root, "packs", packMatch[1]);
    const { refs } = extractModuleReferences(file, content);
    for (const spec of refs) {
      if (spec.startsWith(".")) {
        const target = resolve(dirname(file), spec);
        if (!insideDir(packDir, target)) {
          errors.push(`packs/${packMatch[1]} 禁止相对路径越界导入 (${spec}): ${rel}`);
        }
      } else if (appPackages.has(spec)) {
        errors.push(`packs/${packMatch[1]} 禁止反向导入应用包 (${spec}): ${rel}`);
      }
    }
  }
}

if (errors.length > 0) {
  console.error("边界检查失败：\n" + errors.map((e) => `  - ${e}`).join("\n"));
  process.exit(1);
}
console.log(`边界检查通过（扫描 ${files.length} 个文件，0 违规）`);
