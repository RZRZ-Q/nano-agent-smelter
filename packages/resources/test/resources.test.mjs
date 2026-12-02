import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs, { link, mkdir, readFile, realpath, rename, symlink, unlink, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { basename, dirname, join } from "node:path";
import { test } from "node:test";
import { HooksToken, ResourcesToken, hooksPlugin, memoryStorePlugin, sessionPlugin } from "@smelter/core";
import { boot } from "@smelter/kernel";
import { tempProject } from "../../test-kit/src/index.ts";
import { readResource } from "../dist/files.js";
import { appendEpisode, findProjectRoot, readAdmissions, recordAdmission, resourcesPlugin } from "../dist/index.js";

const digest = (value) => createHash("sha256").update(value).digest("hex");
const skillText = (description, body = "只按需读取的 Skill 正文") => `---\nname: example\ndescription: ${description}\n---\n${body}`;

async function put(path, text) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, text);
  return path;
}

async function install(t, project, options, cwd = project.cwd) {
  const app = await boot([
    memoryStorePlugin(), sessionPlugin({ cwd }), hooksPlugin(),
    resourcesPlugin({ env: project.env, userDir: join(project.home, ".smelter"), ...options }),
  ]);
  t.after(() => app.close());
  const resources = app.get(ResourcesToken);
  const hooks = app.get(HooksToken);
  const signal = new AbortController().signal;
  const scope = { sessionId: "test", rootTaskId: "test", runId: "test", signal, environment: { root: await realpath(project.cwd) } };
  return {
    resources, hooks, signal,
    tail: () => hooks.prepareTail({ cwd, scope, signal, committedMessages: [], tailObservations: [] }),
    check: (name, path, requestSignal = signal) => hooks.checkTool({
      name, args: { path }, callId: "tool", cwd, scope: { ...scope, signal: requestSignal }, signal: requestSignal,
    }),
  };
}

test("从真实路径选择最近的项目根，兼容 worktree .git 文件及非 Git 目录", async (t) => {
  const project = await tempProject(t);
  const inner = join(project.cwd, "child");
  const nested = join(inner, "src");
  await put(join(inner, ".git"), "gitdir: ../shared\n");
  await mkdir(nested);
  const alias = join(project.root, "alias");
  await symlink(nested, alias);
  assert.equal(await findProjectRoot(alias), await realpath(inner));

  // 即使运行环境将 TMPDIR 置于 Git 仓库内部，也能可靠验证无 Git 祖先的目录返回自身。
  const scratch = await realpath(project.scratchDir);
  const originalLstat = fs.lstat;
  const mocked = t.mock.method(fs, "lstat", async (target, ...args) => {
    if (basename(String(target)) === ".git") {
      const parent = dirname(String(target));
      if (scratch === parent || scratch.startsWith(`${parent}/`)) {
        const missing = new Error(`ENOENT: ${target}`);
        missing.code = "ENOENT";
        throw missing;
      }
    }
    return originalLstat(target, ...args);
  });
  syncBuiltinESMExports();
  try {
    assert.equal(await findProjectRoot(project.scratchDir), scratch);
  } finally {
    mocked.mock.restore();
    syncBuiltinESMExports();
  }
});

test("AGENTS 和 Skill 索引进入静态前缀，身份与项目、历次工作记忆刷新到尾部", async (t) => {
  const project = await tempProject(t);
  const userHome = join(project.home, ".smelter");
  const user = await put(join(userHome, "USER.md"), "用户偏好初版");
  const memory = await put(join(project.cwd, ".smelter/memory/MEMORY.md"), "索引初版，详情见 topic.md");
  const episode = await put(join(project.cwd, ".smelter/memory/episodes/index.md"), "历次工作摘要初版");
  const rule = await put(join(project.cwd, "AGENTS.md"), "项目静态规则");
  await Promise.all([
    put(join(userHome, "AGENTS.md"), "全局静态规则"),
    put(join(userHome, "SOUL.md"), "用户身份"),
    put(join(project.cwd, ".smelter/memory/topic.md"), "只按需读取的主题正文"),
    put(join(userHome, "skills/example/SKILL.md"), skillText("测试 Skill")),
  ]);
  const { hooks, resources, tail } = await install(t, project, { loadIdentity: true });
  const [initial] = await hooks.collectStaticPrefixes();
  assert.match(initial.text, /全局静态规则[\s\S]*项目静态规则[\s\S]*测试 Skill/);
  assert.doesNotMatch(initial.text, /只按需读取的 Skill 正文|用户偏好初版|索引初版|历次工作摘要初版/);
  const first = await tail();
  const initialTail = first.observations.map(({ text }) => text).join("\n");
  assert.match(initialTail, /用户身份[\s\S]*用户偏好初版[\s\S]*索引初版[\s\S]*历次工作摘要初版/);
  assert.doesNotMatch(initialTail, /只按需读取的主题正文/);
  assert.deepEqual(first.notes[0].data.sources.map(({ kind }) => kind), [
    "instructions", "instructions", "skill", "identity", "identity", "memory", "episode",
  ]);

  await Promise.all([
    writeFile(user, "用户偏好更新"), writeFile(memory, "索引更新"),
    writeFile(episode, "历次工作摘要更新"), writeFile(rule, "项目规则更新"),
  ]);
  const second = await tail();
  assert.match(second.observations.map(({ text }) => text).join("\n"), /项目规则更新[\s\S]*用户偏好更新[\s\S]*索引更新[\s\S]*历次工作摘要更新/);
  assert.deepEqual(await hooks.collectStaticPrefixes(), [initial]);
  assert.equal(resources.inspect().staticInstructions, initial.text);
});

test("忽略旧记忆目录，身份、记忆限额和资源总预算报告诊断", async (t) => {
  const project = await tempProject(t);
  const userDir = join(project.home, ".smelter");
  await put(join(project.cwd, ".nano/memory/MEMORY.md"), "旧索引");
  const { resources, tail, check } = await install(t, project, { memory: "read", loadIdentity: true });
  assert.deepEqual((await tail()).observations, []);
  const identity = await put(join(userDir, "USER.md"), "界".repeat(6000));
  const memory = await put(join(project.cwd, ".smelter/memory/MEMORY.md"), "界".repeat(3000));
  await tail();
  const { diagnostics } = resources.inspect();
  assert.ok(diagnostics.some(({ path, message }) => path.endsWith("USER.md") && message.includes("16384")));
  assert.ok(diagnostics.some(({ path, message }) => path.endsWith("MEMORY.md") && message.includes("8192")));
  await Promise.all([writeFile(identity, "私用身份"), writeFile(memory, "当前索引")]);

  const limited = await install(t, project, { maxResourceBytes: 512 });
  await put(join(project.cwd, ".smelter/memory/episodes/index.md"), "🙂".repeat(2048));
  const [prefix] = await limited.hooks.collectStaticPrefixes();
  const observations = (await limited.tail()).observations.map(({ text }) => text);
  assert.ok(Buffer.byteLength(prefix.text + observations.join("")) <= 512);
  assert.match(observations.join(""), /当前索引/);
  assert.doesNotMatch(observations.join(""), /私用身份|�/);
  assert.ok(limited.resources.inspect().diagnostics.some(({ message }) => /截断/.test(message)));

  assert.equal((await check("write", ".smelter/memory/topic.md")).decision, "deny");
  assert.equal((await check("edit", ".nano/memory/MEMORY.md")).decision, "allow");
  const off = await install(t, project, { memory: "off" });
  assert.deepEqual((await off.tail()).observations, []);
  assert.equal((await off.check("write", ".smelter/memory/topic.md")).decision, "deny");
});

test("资源扫描拒绝越界符号链接、非普通文件、无效 UTF-8 和 NUL", async (t) => {
  const project = await tempProject(t);
  const userDir = join(project.home, ".smelter");
  const outside = await put(join(project.scratchDir, "outside.md"), "项目外资料");
  const outsideSkills = join(project.scratchDir, "outside-skill");
  await put(join(outsideSkills, "SKILL.md"), skillText("不允许索引"));
  await Promise.all([
    symlink(outside, join(project.cwd, "AGENTS.md")),
    mkdir(join(userDir, "SOUL.md")),
    writeFile(join(userDir, "USER.md"), Buffer.from([0xe2])),
    put(join(project.cwd, ".smelter/memory/MEMORY.md"), "索引\0含 NUL"),
    mkdir(join(project.cwd, ".smelter/skills"), { recursive: true }),
  ]);
  await symlink(outsideSkills, join(project.cwd, ".smelter/skills/example"));
  const { resources } = await install(t, project, { loadIdentity: true });
  const { diagnostics, skills, sources } = resources.inspect();
  for (const expected of [/超出允许范围/, /普通文件/, /UTF-8/, /NUL/]) {
    assert.ok(diagnostics.some(({ message }) => expected.test(message)), String(expected));
  }
  assert.deepEqual(skills, []);
  assert.deepEqual(sources, []);
  await symlink(project.scratchDir, join(project.cwd, ".smelter/memory/episodes"));
  await assert.rejects(appendEpisode(project.cwd, { text: "提议" }), /超出允许范围/);
  await assert.rejects(recordAdmission(project.cwd, {
    status: "proposed", targetPath: "AGENTS.md", previousHash: null, nextHash: digest("提议"),
    source: "test", reason: "校验范围",
  }), /超出允许范围/);
  assert.equal(await readFile(outside, "utf8"), "项目外资料");
});

test("按需读取和写入主题时，拒绝符号链接越过项目记忆目录", async (t) => {
  const project = await tempProject(t);
  const outside = await put(join(project.cwd, "outside.md"), "记忆目录之外");
  const local = await put(join(project.cwd, ".smelter/memory/local.md"), "合法主题");
  const escaped = join(dirname(local), "escaped.md");
  await symlink(outside, escaped);
  const { resources, check, signal } = await install(t, project);
  assert.equal(await resources.readOverride(local, signal), undefined);
  await assert.rejects(resources.readOverride(escaped, signal), /超出允许范围/);
  assert.equal((await check("write", local)).decision, "allow");
  assert.equal((await check("edit", escaped)).decision, "deny");
  assert.equal(await readFile(outside, "utf8"), "记忆目录之外");
});

test("准入 JSONL 保留拟议、接受、冲突拒绝和替代记录，事件日志只追加", async (t) => {
  const { cwd } = await tempProject(t);
  const targetPath = ".smelter/memory/topic.md";
  const target = await put(join(cwd, targetPath), "初始主题");
  const initial = digest("初始主题");
  const first = digest("第一个候选");
  const second = digest("第二个候选");
  const chain = [
    { status: "proposed", previousHash: initial, nextHash: first, reason: "候选一" },
    { status: "proposed", previousHash: initial, nextHash: second, reason: "候选二使用同一基线" },
    { status: "accepted", previousHash: initial, nextHash: first, reason: "审核接受候选一" },
    { status: "rejected", previousHash: initial, nextHash: second, reason: "基线已被接受的候选一替代" },
    { status: "superseded", previousHash: first, nextHash: second, reason: "用新基线复审" },
  ].map((entry) => ({ targetPath, source: "会话 1", ...entry }));
  assert.deepEqual(await readAdmissions(cwd), []);
  for (const entry of chain) await recordAdmission(cwd, entry);
  assert.deepEqual(await readAdmissions(cwd), chain);
  assert.equal(await readFile(target, "utf8"), "初始主题");
  const events = [{ summary: "先后顺序取决于打开文件的时机" }, { summary: "并发写入仍保留每条 JSONL" }];
  await Promise.all(events.map((entry) => appendEpisode(cwd, entry)));
  const rows = (await readFile(join(cwd, ".smelter/memory/episodes/events.jsonl"), "utf8")).trim().split("\n");
  assert.deepEqual(new Set(rows.map((row) => JSON.parse(row).summary)), new Set(events.map((entry) => entry.summary)));
});

test("Skill 同名覆盖记录来源及被遮蔽路径，正文哈希在读取后才填充", async (t) => {
  const project = await tempProject(t);
  const user = await put(join(project.home, ".smelter/skills/example/SKILL.md"), skillText("用户"));
  await put(join(project.cwd, ".nano/skills/old/SKILL.md"), skillText("旧项目"));
  const current = await put(join(project.cwd, ".smelter/skills/current/SKILL.md"), skillText("项目").replaceAll("\n", "\r"));
  const explicitText = skillText("显式");
  const explicit = await put(join(project.cwd, "override/SKILL.md"), explicitText);
  const { resources, signal } = await install(t, project, { skills: ["override"] });
  const initial = resources.inspect();
  const info = initial.skills[0];
  assert.equal(info.name, "example");
  assert.equal(info.source, "explicit");
  assert.equal(info.path, await realpath(explicit));
  assert.deepEqual(info.shadowed, await Promise.all([user, current].map((path) => realpath(path))));
  assert.equal(info.bodyHash, undefined);
  assert.deepEqual(await resources.readOverride(explicit, signal), { text: explicitText, hash: digest(explicitText) });
  const updated = resources.inspect();
  assert.equal(updated.skills[0].bodyHash, digest(explicitText));
  assert.notEqual(updated.sources.find(({ kind }) => kind === "skill").hash, updated.skills[0].bodyHash);
  assert.equal(updated.staticInstructions, initial.staticInstructions);
});

test("社区与项目 Skill 路径按优先级覆盖，并保留静态索引的 JSON 哈希", async (t) => {
  const project = await tempProject(t);
  const layers = [
    [project.home, ".agents/skills"], [project.home, ".pi/agent/skills"], [project.home, ".smelter/skills"],
    [project.cwd, ".claude/skills"], [project.cwd, ".pi/skills"], [project.cwd, ".agents/skills"],
    [project.cwd, ".smelter/skills"],
  ];
  const shadowed = await Promise.all(layers.map(([base, directory]) =>
    put(join(base, directory, "example", "SKILL.md"), skillText(directory)).then((path) => realpath(path)),
  ));
  const explicit = await put(join(project.cwd, "override/SKILL.md"), skillText("显式"));
  const { resources } = await install(t, project, { env: project.env, skills: ["override"] });
  const snapshot = resources.inspect();
  assert.equal(snapshot.skills.length, 1);
  const [entry] = snapshot.skills;
  assert.deepEqual(entry, { name: "example", description: "显式", path: await realpath(explicit), source: "explicit", shadowed });
  const json = JSON.stringify(entry);
  assert.ok(snapshot.staticInstructions.includes(`<available_skills>\n可用 Skill（匹配任务时先读取 SKILL.md）\n${json}\n</available_skills>`));
  assert.deepEqual(snapshot.sources.filter(({ kind }) => kind === "skill"), [{ kind: "skill", path: entry.path, hash: digest(json) }]);
});

test("Skill 用户目录隔离同时检查 HOME 和用户目录的真实路径", async (t) => {
  const project = await tempProject(t);
  const hostSkill = await put(join(project.home, ".agents/skills/example/SKILL.md"), skillText("HOME Skill"));
  const isolatedUserDir = join(project.scratchDir, ".smelter");
  const isolatedSkill = await put(join(isolatedUserDir, "skills/example/SKILL.md"), skillText("隔离 Skill"));
  const alias = join(project.home, "profile");
  await symlink(isolatedUserDir, alias, "dir");

  for (const userDir of [isolatedUserDir, alias]) {
    const { resources } = await install(t, project, { env: project.env, userDir });
    assert.deepEqual(resources.inspect().skills, [{
      name: "example", description: "隔离 Skill", path: await realpath(isolatedSkill), source: "user",
    }]);
  }
  const { resources } = await install(t, project, { env: { HOME: project.home }, userDir: undefined });
  assert.deepEqual(resources.inspect().skills, [{
    name: "example", description: "HOME Skill", path: await realpath(hostSkill), source: "user",
  }]);

  const isolatedHome = join(project.scratchDir, "home");
  await mkdir(join(isolatedHome, ".agents"), { recursive: true });
  await symlink(dirname(dirname(hostSkill)), join(isolatedHome, ".agents/skills"), "dir");
  const isolated = await install(t, project, { env: { HOME: isolatedHome }, userDir: undefined });
  assert.deepEqual(isolated.resources.inspect().skills, []);
  assert.ok(isolated.resources.inspect().diagnostics.some(({ message }) => /超出允许范围/.test(message)));

  await symlink(isolatedUserDir, join(isolatedHome, ".smelter"), "dir");
  await assert.rejects(install(t, project, { env: { HOME: isolatedHome }, userDir: undefined }), /超出允许范围/);
});

test("显式 Skill 缺失、无效和超大 frontmatter 均阻止启动", async (t) => {
  const project = await tempProject(t);
  await put(join(project.cwd, "malformed/SKILL.md"), "---\nname: BAD_NAME\ndescription: hello\n---\n");
  await put(join(project.cwd, "oversize/SKILL.md"), `---\nname: example\ndescription: ${"a".repeat(65536)}\n---\n`);
  for (const path of ["missing", "malformed", "oversize"]) {
    await assert.rejects(install(t, project, { skills: [path] }), new RegExp(`显式 Skill 加载失败：.+${path}。原因：`));
  }
});

test("固定资源可注册快照与读取覆盖，撤销后停止提供尾部和覆盖", async (t) => {
  const project = await tempProject(t);
  const { hooks, resources, signal, tail } = await install(t, project);
  const path = join(await realpath(project.cwd), "virtual", "SKILL.md");
  const text = "固定 Skill 正文";
  const hash = digest(text);
  let calls = 0;
  const dispose = resources.registerProvider({
    owner: "fixture",
    async provide() {
      calls++;
      return {
        staticInstructions: "固定资源静态指令",
        sources: [{ kind: "fixed", path, hash }],
        skills: [{ name: "fixed", description: "固定 Skill", path, source: "fixed", bodyHash: hash }],
        tailObservations: [{ id: "fixture", owner: "fixture", text: "固定资源观察", source: path, createdAt: 0 }],
        async readOverride(requested) { if (requested === path) return { text, hash }; },
      };
    },
  });
  const [prefix] = await hooks.collectStaticPrefixes();
  assert.match(prefix.text, /固定资源静态指令/);
  assert.doesNotMatch(prefix.text, /固定 Skill 正文/);
  assert.deepEqual(await resources.readOverride(path, signal), { text, hash });
  assert.equal((await tail()).observations[0].text, "固定资源观察");
  assert.equal(resources.inspect().skills[0].bodyHash, hash);
  assert.equal(calls, 1);
  dispose();
  assert.equal(await resources.readOverride(path, signal), undefined);
  assert.deepEqual((await tail()).observations, []);
  assert.deepEqual(await hooks.collectStaticPrefixes(), [prefix]);
});

test("beforeTool 对真实路径应用嵌套规则，待下一次尾部加载后才放行", async (t) => {
  const project = await tempProject(t);
  const nested = join(project.cwd, "nested");
  const target = await put(join(nested, "data.txt"), "目标");
  const rule = await put(join(nested, "AGENTS.md"), "嵌套规则初版");
  await symlink(nested, join(project.cwd, "alias"));
  const { resources, hooks, signal, check, tail } = await install(t, project, { memory: "read" });
  await hooks.collectStaticPrefixes();
  assert.equal((await tail()).observations.length, 0);
  const path = "alias/data.txt";
  assert.equal((await check("edit", path)).decision, "deny");
  assert.equal((await check("read", path)).decision, "allow");
  const discovered = await resources.readInstructions(target, signal);
  assert.deepEqual(discovered.sources, [{ kind: "instructions", path: await realpath(rule), hash: digest("嵌套规则初版") }]);
  assert.equal((await check("write", path)).decision, "deny");
  assert.match((await tail()).observations[0].text, /嵌套规则初版/);
  assert.equal((await check("edit", path)).decision, "allow");
  await writeFile(rule, "嵌套规则改动");
  assert.equal((await check("write", path)).decision, "deny");
  assert.match((await tail()).observations[0].text, /嵌套规则改动/);
  assert.equal((await check("write", path)).decision, "allow");

  const memoryPath = await put(join(project.cwd, ".smelter/memory/topic.md"), "只读");
  await symlink(dirname(memoryPath), join(project.cwd, "memory-alias"));
  assert.equal((await check("write", "memory-alias/topic.md")).decision, "deny");
});

test("目录指令逐级选取覆盖文件、AGENTS 和 CLAUDE，发现与写入门禁使用同一选择", async (t) => {
  const project = await tempProject(t);
  const userDir = join(project.home, ".smelter");
  const root = await realpath(project.cwd);
  const ancestor = await put(join(root, "a/CLAUDE.md"), "上级 CLAUDE");
  const standard = await put(join(root, "a/b/AGENTS.md"), "中层 AGENTS");
  const override = await put(join(root, "a/b/c/AGENTS.override.md"), "下级覆盖");
  const fallback = await put(join(root, "a/b/c/AGENTS.md"), "下级回退");
  const target = await put(join(dirname(override), "data.txt"), "目标");
  await Promise.all([
    put(join(userDir, "AGENTS.override.md"), "用户覆盖"),
    put(join(userDir, "AGENTS.md"), "被遮蔽用户 AGENTS"),
    put(join(userDir, "CLAUDE.md"), "被遮蔽用户 CLAUDE"),
    put(join(root, "CLAUDE.md"), "根目录 CLAUDE"),
    put(join(root, "a/b/CLAUDE.md"), "被遮蔽中层 CLAUDE"),
    put(join(root, "a/b/c/CLAUDE.md"), "被遮蔽下级 CLAUDE"),
  ]);
  const { resources, hooks, signal, check, tail } = await install(t, project, { memory: "off" });
  const [prefix] = await hooks.collectStaticPrefixes();
  assert.match(prefix.text, /用户覆盖[\s\S]*根目录 CLAUDE/);
  assert.doesNotMatch(prefix.text, /被遮蔽/);
  assert.equal((await check("write", target)).reason.split("：").at(-1), ancestor);
  assert.deepEqual((await resources.readInstructions(target, signal)).sources.map(({ path }) => path), [ancestor, standard, override]);
  assert.equal((await check("edit", target)).decision, "deny");
  assert.deepEqual((await tail()).observations.map(({ source }) => source), [ancestor, standard, override]);
  assert.equal((await check("write", target)).decision, "allow");

  await unlink(override);
  assert.deepEqual((await resources.readInstructions(target, signal)).sources.map(({ path }) => path), [fallback]);
  assert.equal((await check("write", target)).reason.split("：").at(-1), fallback);
  assert.deepEqual((await tail()).observations.map(({ source }) => source), [ancestor, standard, fallback]);
  assert.equal((await check("edit", target)).decision, "allow");

  await put(override, Buffer.from([0xff]));
  assert.deepEqual((await resources.readInstructions(target, signal)).sources, []);
  assert.ok((await check("write", target)).reason.startsWith(`目录指令不可读，禁止修改：${override}`));
});

test("不可读的目录指令记录诊断，继续发现下级指令并拒绝修改", async (t) => {
  const project = await tempProject(t);
  const root = await realpath(project.cwd);
  const invalid = await put(join(root, "a/AGENTS.md"), Buffer.from([0xff]));
  const directory = join(root, "a/b/AGENTS.md");
  await mkdir(directory, { recursive: true });
  const large = await put(join(root, "a/b/c/AGENTS.md"), Buffer.alloc(1024 * 1024 + 1, 65));
  const outside = await put(join(project.scratchDir, "outside.md"), "项目外规则");
  const escaped = join(root, "a/b/c/d/AGENTS.md");
  const rule = await put(join(root, "a/b/c/d/e/AGENTS.md"), "有效的下级规则");
  await symlink(outside, escaped);
  const target = await put(join(dirname(rule), "data.txt"), "可读正文");
  const { resources, signal, check } = await install(t, project);

  assert.deepEqual((await resources.readInstructions(target, signal)).sources, [
    { kind: "instructions", path: rule, hash: digest("有效的下级规则") },
  ]);
  const diagnostics = new Map(resources.inspect().diagnostics.map(({ path, message }) => [path, message]));
  for (const [path, message] of [[invalid, /UTF-8/], [directory, /普通文件/], [large, /超过/], [escaped, /超出允许范围/]]) {
    assert.match(diagnostics.get(path), message);
  }
  for (const tool of ["write", "edit"]) {
    const result = await check(tool, target);
    assert.equal(result.decision, "deny");
    assert.ok(result.reason.startsWith(`目录指令不可读，禁止修改：${invalid}`));
  }
  assert.equal((await check("write", "ordinary.md")).decision, "allow");

  const controller = new AbortController();
  const cancelled = new Error("测试取消原因");
  controller.abort(cancelled);
  await assert.rejects(resources.readInstructions(target, controller.signal), (error) => error === cancelled);
  await assert.rejects(check("write", target, controller.signal), (error) => error === cancelled);
});

test("project 记忆禁止工具修改日志及其别名，普通 Markdown 仍可写", async (t) => {
  const project = await tempProject(t);
  const { cwd } = project;
  const { check } = await install(t, project, { memory: "project" });
  const logs = [".smelter/memory/admissions.jsonl", ".smelter/memory/episodes/events.jsonl"];
  await symlink(cwd, join(cwd, "project-alias"), "dir");
  for (const path of logs) {
    assert.equal((await check("write", path)).decision, "deny");
    assert.equal((await check("write", join("project-alias", path))).decision, "deny");
    if (process.platform === "darwin" || process.platform === "win32") {
      assert.equal((await check("write", path.toUpperCase())).decision, "deny");
    }
  }

  const topic = ".smelter/memory/topic.md";
  await recordAdmission(cwd, {
    status: "proposed", targetPath: topic, previousHash: null, nextHash: digest("主题"), source: "test", reason: "提议",
  });
  await appendEpisode(cwd, { summary: "原始事件" });
  for (const [index, path] of logs.entries()) {
    const lexical = join(cwd, path);
    const actual = join(cwd, `canonical-${index}.jsonl`);
    const alias = join(cwd, `alias-${index}.jsonl`);
    const hardlink = join(cwd, `hardlink-${index}.jsonl`);
    await rename(lexical, actual);
    await symlink(actual, lexical);
    await symlink(lexical, alias);
    await link(actual, hardlink);
    for (const tool of ["write", "edit"]) {
      for (const candidate of [path, actual, alias, hardlink]) {
        const result = await check(tool, candidate);
        assert.equal(result.decision, "deny", `${tool} ${candidate}`);
        assert.match(result.reason, /仅允许通过专用接口追加/);
      }
    }
  }
  for (const path of [topic, ".smelter/memory/MEMORY.md"]) {
    assert.equal((await check("write", path)).decision, "allow");
    assert.equal((await check("edit", path)).decision, "allow");
  }
});

test("打开句柄后复核父目录身份和实际范围，拒绝读取或追加并关闭句柄", async (t) => {
  const project = await tempProject(t);
  const root = await realpath(project.cwd);
  const outside = await realpath(project.scratchDir);
  const resource = await put(join(root, "nested/AGENTS.md"), "原始规则");
  const events = await put(join(root, ".smelter/memory/episodes/events.jsonl"), '{"summary":"原始事件"}\n');
  const originalOpen = fs.open;
  const handles = [];
  const intercepted = t.mock.method(fs, "open", async (path, ...args) => {
    const file = await originalOpen(path, ...args);
    if (path !== resource && path !== events) return file;
    handles.push(file);
    const parent = dirname(path);
    const moved = `${parent}-original`;
    await rename(parent, moved);
    // 保持文件 inode 不变，只改变父目录，精确覆盖打开后的目录复核。
    if (path === resource) {
      await mkdir(parent);
      await link(join(moved, basename(path)), path);
    } else {
      await link(join(moved, basename(path)), join(outside, basename(path)));
      await symlink(outside, parent, "dir");
    }
    return file;
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(readResource(root, resource, new AbortController().signal), /打开期间发生变化/);
    await assert.rejects(appendEpisode(root, { summary: "本次不得写入" }), /父目录已变化或超出允许范围/);
    assert.equal(await readFile(join(outside, basename(events)), "utf8"), '{"summary":"原始事件"}\n');
    assert.deepEqual(handles.map(({ fd }) => fd), [-1, -1]);
  } finally {
    intercepted.mock.restore();
    syncBuiltinESMExports();
    await Promise.all(handles.filter(({ fd }) => fd !== -1).map((file) => file.close()));
  }
});
