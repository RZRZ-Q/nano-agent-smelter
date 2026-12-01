import assert from "node:assert/strict";
import { realpath, symlink } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { ExecutionEnvironmentToken } from "@smelter/core";
import { boot } from "@smelter/kernel";
import { tempProject } from "@smelter/test-kit";
import { createDockerEnvironment, DockerCleanupError, dockerEnvironmentPlugin } from "../dist/docker-environment.js";

const containerId = "f".repeat(64);

function outcome(fields = {}) {
  return {
    code: 0, signal: null, stdout: "", stderr: "", stdoutTruncated: false, stderrTruncated: false,
    timedOut: false, cancelled: false, outputLimited: false, ...fields,
  };
}

async function fixture(t, behaviors = {}) {
  const project = await tempProject(t, "smelter-docker-");
  const sourceRoot = await realpath(project.cwd);
  const calls = [];
  const state = { name: "", exists: false, running: false, active: false };
  const options = {
    root: project.cwd,
    image: "fixture-image:local",
    ...behaviors.options,
    async dockerExec(args, input) {
      calls.push({ args, ...input });
      switch (args[0]) {
        case "create":
          state.name = args.find((arg) => arg.startsWith("--name=")).slice("--name=".length);
          state.exists = true;
          return behaviors.create?.() ?? outcome({ stdout: `${containerId}\n` });
        case "start":
          assert.equal(args[1], state.name);
          assert.equal(state.exists, true);
          state.running = true;
          return outcome();
        case "inspect": {
          const target = args[2];
          assert.deepEqual(args.slice(0, 2), ["inspect", "--type=container"]);
          assert.ok(target === state.name || target === containerId);
          const failure = behaviors.inspectFailure?.(state);
          if (failure) return failure;
          if (!state.exists) return outcome({ code: 1, stderr: `Error: No such container: ${target}\n` });
          const container = {
            Name: `/${state.name}`,
            State: { Running: state.running },
            Config: { User: "1000:1000" },
            HostConfig: {
              NetworkMode: options.network ?? "none", ReadonlyRootfs: true, CapDrop: ["ALL"], CapAdd: null,
              SecurityOpt: ["no-new-privileges"], Privileged: false, Init: true, PidsLimit: 64,
              Memory: 1073741824, MemorySwap: 1073741824, NanoCpus: 1000000000,
              Tmpfs: {
                "/workspace": "rw,exec,nosuid,nodev,size=536870912,mode=0700,uid=1000,gid=1000",
                "/tmp": "rw,exec,nosuid,nodev,size=268435456,mode=1777",
              },
              Mounts: [{ Type: "bind", Source: sourceRoot, Target: "/source", ReadOnly: true, BindOptions: { NonRecursive: true } }],
            },
            Mounts: [{ Type: "bind", Source: sourceRoot, Destination: "/source", RW: false }],
          };
          behaviors.mutateInspect?.(container, state);
          return outcome({ stdout: JSON.stringify([container]) });
        }
        case "exec":
          assert.equal(state.running, true);
          if (args[2] === "cp") return outcome();
          return behaviors.exec?.(args, input, state) ?? outcome();
        case "rm": {
          assert.deepEqual(args.slice(0, 3), ["rm", "-f", "-v"]);
          assert.ok(args[3] === state.name || args[3] === containerId);
          assert.equal(input.signal.aborted, false);
          const failure = behaviors.removeFailure?.(state);
          if (failure) return failure;
          Object.assign(state, { exists: false, running: false, active: false });
          return outcome();
        }
        default:
          assert.fail(`未登记的 Docker 调用 ${args[0]}`);
      }
    },
  };
  return { project, sourceRoot, options, calls, state };
}

test("DockerEnvironment 插件启动独立核验隔离边界并在关闭时复核移除", async (t) => {
  const { project, sourceRoot, options, calls, state } = await fixture(t);
  const plugin = dockerEnvironmentPlugin(options);
  const app = await boot([{
    ...plugin,
    setup(ctx) {
      return plugin.setup({
        ...ctx,
        defer(cleanup) {
          assert.equal(calls.length, 0);
          ctx.defer(cleanup);
        },
      });
    },
  }]);
  const environment = app.get(ExecutionEnvironmentToken);
  assert.equal(environment.kind, "docker");
  assert.equal(environment.root, sourceRoot);
  assert.deepEqual(calls.map(({ args }) => args[0]), ["create", "inspect", "start", "inspect", "exec"]);
  const create = calls[0].args;
  for (const arg of ["--network=none", "--read-only", "--cap-drop=ALL", "--security-opt=no-new-privileges", "--init",
    "--pids-limit=64", "--memory=1073741824", "--memory-swap=1073741824", "--cpus=1", "--user=1000:1000", "--pull=never"]) {
    assert.ok(create.includes(arg), arg);
  }
  assert.equal(create[create.indexOf("--mount") + 1],
    `type=bind,"source=${await realpath(project.cwd)}",target=/source,readonly,bind-recursive=disabled`);
  assert.match(create[create.indexOf("--tmpfs") + 1], /^\/workspace:rw,exec,nosuid,nodev,.+uid=1000,gid=1000$/);
  assert.match(create[create.lastIndexOf("--tmpfs") + 1], /^\/tmp:rw,exec,nosuid,nodev,.+mode=1777$/);
  assert.deepEqual(calls[4].args, ["exec", state.name, "cp", "-R", "-P", "--", "/source/.", "/workspace"]);

  await app.close();
  await environment.terminateAll();
  assert.deepEqual(calls.slice(5).map(({ args }) => args), [
    ["rm", "-f", "-v", containerId], ["inspect", "--type=container", containerId],
  ]);
  assert.equal(state.exists, false);
});

test("网络仅由显式可信配置开启，非零用户和资源限制在启动前校验", async (t) => {
  const { options, calls } = await fixture(t, { options: { network: "bridge" } });
  await assert.rejects(createDockerEnvironment({ ...options, network: "host" }), /仅支持 none/);
  await assert.rejects(createDockerEnvironment({ ...options, user: "0:0" }), /非零 UID:GID/);
  await assert.rejects(createDockerEnvironment({ ...options, pidsLimit: -1 }), /进程数上限/);
  assert.equal(calls.length, 0);
  const environment = await createDockerEnvironment(options);
  assert.ok(calls[0].args.includes("--network=bridge"));
  await environment.terminateAll();
});

test("容器启动前后的隔离配置不匹配时强制移除且拒绝运行任务", async (t) => {
  const mismatches = [
    ["network", true, ({ HostConfig }) => { HostConfig.NetworkMode = "host"; }],
    ["readonly", false, ({ HostConfig }) => { HostConfig.ReadonlyRootfs = false; }],
    ["cap-drop", true, ({ HostConfig }) => { HostConfig.CapDrop = []; }],
    ["no-new-privileges", true, ({ HostConfig }) => { HostConfig.SecurityOpt = ["no-new-privileges=false"]; }],
    ["user", true, ({ Config }) => { Config.User = "0:0"; }],
    ["mount", true, ({ Mounts }) => { Mounts[0].RW = true; }],
    ["mount source", true, ({ HostConfig }) => { HostConfig.Mounts[0].Source = "/different"; }],
  ];
  for (const [label, running, mutate] of mismatches) {
    await t.test(label, async (subtest) => {
      const { options, calls, state } = await fixture(subtest, {
        mutateInspect(container, current) {
          if (current.running === running) mutate(container);
        },
      });
      await assert.rejects(createDockerEnvironment(options), /隔离配置与预期不一致/);
      assert.deepEqual(calls.map(({ args }) => args[0]), running
        ? ["create", "inspect", "start", "inspect", "rm", "inspect"]
        : ["create", "inspect", "rm", "inspect"]);
      assert.equal(state.exists, false);
    });
  }
});

test("工作区命令及二进制读写映射容器路径，命令环境不离开容器", async (t) => {
  const data = Buffer.from([0, 0xff, 13, 10]);
  const { project, sourceRoot, options, calls, state } = await fixture(t, {
    exec(args, input) {
      if (input.readLimitBytes !== undefined) return outcome({ bytes: data });
      if (input.input !== undefined) return outcome();
      return outcome({ code: 7, stdout: "output", stderr: "diagnostic" });
    },
  });
  const artifactsRoot = await realpath(project.scratchDir);
  const environment = await createDockerEnvironment({ ...options, artifactsDir: project.scratchDir });
  const signal = new AbortController().signal;
  const cwd = join(project.cwd, "app");
  const path = await environment.resolvePath("sample.bin", cwd);
  assert.equal(path, join(sourceRoot, "app", "sample.bin"));
  assert.deepEqual(await environment.readBytes(path, 3, signal), data.subarray(0, 3));
  await environment.writeBytes(path, data, signal);
  const captured = await environment.spawn({
    command: "echo", args: ["a; b"], cwd, env: { CUSTOM: "a b" },
    timeoutMs: 200, captureLimitBytes: 42, artifactsDir: project.scratchDir,
  }, signal);
  assert.equal(captured.code, 7);
  assert.equal(captured.stdout, "output");
  assert.equal(captured.stderr, "diagnostic");
  assert.deepEqual(calls[5].args.slice(-3), ["read", "/workspace/app/sample.bin", "3"]);
  assert.deepEqual(calls[6].args.slice(-2), ["write", "/workspace/app/sample.bin"]);
  assert.deepEqual(calls[6].input, data);
  assert.deepEqual(calls[7].args, ["exec", "--workdir", "/workspace/app", "--env", "CUSTOM=a b", state.name, "echo", "a; b"]);
  assert.equal(calls[7].timeoutMs, 200);
  assert.equal(calls[7].captureLimitBytes, 42);
  assert.equal(calls[7].artifactsDir, artifactsRoot);
  await assert.rejects(environment.spawn({ command: "true", artifactsDir: project.cwd }, signal), /工件目录须与执行环境配置/);
  await assert.rejects(environment.resolvePath("../outside"), /超出 Docker 工作区/);
  await assert.rejects(environment.spawn({ command: "false", cwd: project.root }, signal), /超出 Docker 工作区/);
  assert.equal(calls.length, 8);
  await environment.terminateAll();
});

test("符号链接根目录规范化为真实路径并兼容原始路径与真实路径访问", async (t) => {
  const { project, sourceRoot, options, calls, state } = await fixture(t, {
    exec(_args, input) {
      if (input.readLimitBytes !== undefined) return outcome({ bytes: Buffer.from("ok") });
      return outcome({ code: 0, stdout: "ok" });
    },
  });
  const linkRoot = join(project.root, "workspace-link");
  const linkArtifacts = join(project.root, "scratch-link");
  await symlink(project.cwd, linkRoot);
  await symlink(project.scratchDir, linkArtifacts);
  const artifactsRoot = await realpath(project.scratchDir);
  const environment = await createDockerEnvironment({
    ...options,
    root: linkRoot,
    artifactsDir: linkArtifacts,
  });
  const signal = new AbortController().signal;
  assert.equal(environment.root, sourceRoot);
  assert.equal(environment.artifactsDir, artifactsRoot);
  assert.equal(await environment.resolvePath("seed.txt", sourceRoot), join(sourceRoot, "seed.txt"));
  assert.equal(await environment.resolvePath("seed.txt", linkRoot), join(sourceRoot, "seed.txt"));
  await environment.readBytes(join(sourceRoot, "seed.txt"), 16, signal);
  await environment.readBytes(join(linkRoot, "seed.txt"), 16, signal);
  await environment.spawn({ command: "pwd", cwd: sourceRoot, artifactsDir: artifactsRoot }, signal);
  await environment.spawn({ command: "pwd", cwd: linkRoot, artifactsDir: linkArtifacts }, signal);
  assert.deepEqual(calls[5].args.slice(-3), ["read", "/workspace/seed.txt", "16"]);
  assert.deepEqual(calls[6].args.slice(-3), ["read", "/workspace/seed.txt", "16"]);
  assert.deepEqual(calls[7].args, ["exec", "--workdir", "/workspace", state.name, "pwd"]);
  assert.deepEqual(calls[8].args, ["exec", "--workdir", "/workspace", state.name, "pwd"]);
  await assert.rejects(environment.resolvePath("../outside", linkRoot), /超出 Docker 工作区/);
  await assert.rejects(environment.resolvePath("../outside", sourceRoot), /超出 Docker 工作区/);
  await environment.terminateAll();
});

test("命令超时、取消及输出限额均移除仍在运行的容器", async (t) => {
  const interruptions = ["timedOut", "cancelled", "outputLimited"];
  for (const interruption of interruptions) {
    await t.test(interruption, async (subtest) => {
      const entered = Promise.withResolvers();
      const { options, calls, state } = await fixture(subtest, {
        async exec(_args, { signal }, current) {
          current.active = true;
          entered.resolve();
          if (interruption === "outputLimited") return outcome({ code: null, outputLimited: true });
          return new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
        },
      });
      const environment = await createDockerEnvironment(options);
      const controller = new AbortController();
      const task = environment.spawn({ command: "sleep", args: ["100"], timeoutMs: interruption === "timedOut" ? 20 : 5_000 }, controller.signal);
      await entered.promise;
      if (interruption === "cancelled") controller.abort();
      const result = await task;
      for (const field of interruptions) assert.equal(result[field], field === interruption);
      assert.equal(state.active, false);
      assert.equal(state.exists, false);
      assert.deepEqual(calls.slice(-2).map(({ args }) => args[0]), ["rm", "inspect"]);
      await assert.rejects(environment.spawn({ command: "true" }, new AbortController().signal), /执行环境已关闭/);
    });
  }
});

test("清理必须移除并独立验证目标容器不存在，失败可重试", async (t) => {
  const failures = [
    ["rm 失败，容器仍存在", {
      removeFailure: () => outcome({ code: 1, stderr: "Docker daemon unavailable" }),
    }, /强制移除失败.*复核后容器仍存在/],
    ["rm 成功，容器仍存在", { removeFailure: () => outcome() }, /复核后容器仍存在/],
    ["inspect daemon 失败", {
      inspectFailure: ({ exists }) => !exists ? outcome({ code: 1, stderr: "Docker daemon unavailable" }) : undefined,
    }, /清理复核失败.*Docker daemon unavailable/],
    ["inspect 返回其他容器不存在", {
      inspectFailure: ({ exists }) => !exists ? outcome({ code: 1, stderr: "Error: No such container: other-container" }) : undefined,
    }, /清理复核失败.*other-container/],
  ];
  for (const [label, failure, expected] of failures) {
    await t.test(label, async (subtest) => {
      const behavior = { ...failure };
      const { options, calls, state } = await fixture(subtest, behavior);
      const environment = await createDockerEnvironment(options);
      let cleanup;
      await assert.rejects(environment.terminateAll(), (error) => {
        assert.ok(error instanceof DockerCleanupError);
        assert.equal(error.containerId, containerId);
        assert.match(error.message, expected);
        cleanup = error.retryCleanup;
        return true;
      });
      assert.deepEqual(calls.slice(-2).map(({ args }) => args[0]), ["rm", "inspect"]);
      delete behavior.removeFailure;
      delete behavior.inspectFailure;
      await Promise.all([cleanup(), environment.terminateAll()]);
      assert.equal(state.exists, false);
      assert.deepEqual(calls.slice(5).map(({ args }) => args[0]), ["rm", "inspect", "rm", "inspect"]);
    });
  }
});

test("rm 瞬时失败但 inspect 已确认容器不存在时清理完成", async (t) => {
  const { calls, options, state } = await fixture(t, {
    removeFailure(current) {
      current.exists = false;
      return outcome({ code: 1, stderr: "Docker daemon unavailable" });
    },
  });
  const environment = await createDockerEnvironment(options);
  await environment.terminateAll();
  await environment.terminateAll();
  assert.equal(state.exists, false);
  assert.deepEqual(calls.slice(5).map(({ args }) => args[0]), ["rm", "inspect"]);
});

test("启动失败且首次清理失败时，错误保留按 ID 或创建前登记名称重试的入口", async (t) => {
  const startupFailures = [
    ["容器校验失败", { mutateInspect: ({ HostConfig }) => { HostConfig.NetworkMode = "host"; } }, /隔离配置与预期不一致/],
    ["Docker 创建应答丢失", { create: () => { throw new Error("Docker create response lost"); } }, /Docker create response lost/],
  ];
  for (const [label, startupFailure, causeMatch] of startupFailures) {
    await t.test(label, async (subtest) => {
      const behavior = {
        ...startupFailure,
        removeFailure: () => outcome({ code: 1, stderr: "Docker daemon unavailable" }),
      };
      const { calls, options, state } = await fixture(subtest, behavior);
      let cleanup;
      let target;
      await assert.rejects(createDockerEnvironment(options), (error) => {
        assert.ok(error instanceof DockerCleanupError);
        assert.match(error.cause.message, causeMatch);
        target = startupFailure.create ? state.name : containerId;
        assert.match(state.name, /^smelter-[a-f0-9-]{36}$/);
        assert.equal(error.containerId, target);
        cleanup = error.retryCleanup;
        return true;
      });
      const cleanupCalls = [["rm", "-f", "-v", target], ["inspect", "--type=container", target]];
      assert.deepEqual(calls.slice(-2).map(({ args }) => args), cleanupCalls);
      assert.equal(state.exists, true);
      delete behavior.removeFailure;
      const retryStart = calls.length;
      await Promise.all([cleanup(), cleanup()]);
      await cleanup();
      assert.deepEqual(calls.slice(retryStart).map(({ args }) => args), cleanupCalls);
      assert.equal(state.exists, false);
    });
  }
});

test("插件启动和回滚都失败后，启动错误仍可重试清理", async (t) => {
  const behavior = {
    create: () => { throw new Error("Docker create response lost"); },
    removeFailure: () => outcome({ code: 1, stderr: "Docker daemon unavailable" }),
  };
  const { calls, options, state } = await fixture(t, behavior);
  let cleanup;
  await assert.rejects(boot([dockerEnvironmentPlugin(options)]), (error) => {
    assert.ok(error.cause instanceof DockerCleanupError);
    assert.equal(error.cause.containerId, state.name);
    cleanup = error.cause.retryCleanup;
    return true;
  });
  assert.deepEqual(calls.map(({ args }) => args[0]), ["create", "rm", "inspect", "rm", "inspect"]);
  assert.equal(state.exists, true);
  delete behavior.removeFailure;
  await cleanup();
  assert.equal(state.exists, false);
});

test("插件关闭失败后，可通过关闭错误重试清理原容器", async (t) => {
  const behavior = { removeFailure: () => outcome({ code: 1, stderr: "Docker daemon unavailable" }) };
  const { calls, options, state } = await fixture(t, behavior);
  const app = await boot([dockerEnvironmentPlugin(options)]);
  let cleanup;
  await assert.rejects(app.close(), (error) => {
    const [cleanupError] = error.errors;
    assert.ok(cleanupError instanceof DockerCleanupError);
    assert.equal(cleanupError.containerId, containerId);
    cleanup = cleanupError.retryCleanup;
    return true;
  });
  assert.equal(app.has(ExecutionEnvironmentToken), false);
  assert.equal(state.exists, true);
  delete behavior.removeFailure;
  await cleanup();
  assert.equal(state.exists, false);
  assert.deepEqual(calls.slice(5).map(({ args }) => args[0]), ["rm", "inspect", "rm", "inspect"]);
});
