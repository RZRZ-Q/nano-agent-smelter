import test from "node:test";
import assert from "node:assert/strict";
import { boot, token } from "../dist/index.js";

test("kernel 校验重复名称、未声明依赖、重复提供与 setup 后误用", async () => {
  const A = token("A");
  const B = token("B");
  await assert.rejects(() => boot([
    { name: "p", requires: [], setup() {} },
    { name: "p", requires: [], setup() {} },
  ]), /重复/);

  await assert.rejects(() => boot([
    { name: "consumer", requires: [A], setup() {} },
  ]), /缺少依赖/);

  await assert.rejects(() => boot([
    { name: "a", requires: [], setup(ctx) { ctx.provide(A, 1); } },
    { name: "bad", requires: [], setup(ctx) { ctx.get(A); } },
  ]), /未声明依赖/);

  await assert.rejects(() => boot([
    { name: "a", requires: [], setup(ctx) { ctx.provide(A, 1); } },
    { name: "a2", requires: [], setup(ctx) { ctx.provide(A, 2); } },
  ]), /重复提供/);

  let leakedCtx;
  const app = await boot([
    { name: "a", requires: [], setup(ctx) { leakedCtx = ctx; ctx.provide(A, 1); } },
  ]);
  assert.equal(app.has(A), true);
  assert.equal(app.has(B), false);
  assert.throws(() => leakedCtx.provide(B, 2), /setup 已结束/);
  assert.throws(() => leakedCtx.defer(() => {}), /setup 已结束/);
  await app.close();
});

test("kernel setup 失败原子回滚，且消费者清理时仍可访问提供方", async () => {
  const S = token("S");
  const events = [];
  await assert.rejects(() => boot([
    {
      name: "provider",
      requires: [],
      setup(ctx) {
        let alive = true;
        ctx.provide(S, { alive: () => alive });
        ctx.defer(() => { events.push("provider:dispose"); alive = false; });
      },
    },
    {
      name: "consumer",
      requires: [S],
      setup(ctx) {
        const svc = ctx.get(S);
        ctx.defer(() => { events.push(`consumer:dispose:alive=${svc.alive()}`); });
        throw new Error("boom");
      },
    },
  ]), /boom/);

  assert.deepEqual(events, ["consumer:dispose:alive=true", "provider:dispose"]);
});

test("kernel close 幂等、逆序清理并聚合清理异常", async () => {
  const order = [];
  const app = await boot([
    {
      name: "p1",
      requires: [],
      setup(ctx) {
        ctx.defer(async () => { order.push("p1:1"); throw new Error("e1"); });
        ctx.defer(async () => { order.push("p1:2"); });
      },
    },
    {
      name: "p2",
      requires: [],
      setup() {
        return async () => { order.push("p2"); throw new Error("e2"); };
      },
    },
  ]);

  const c1 = app.close();
  const c2 = app.close();
  assert.equal(c1, c2);
  await assert.rejects(() => c1, (err) => err instanceof AggregateError && err.errors.length === 2);
  assert.deepEqual(order, ["p2", "p1:2", "p1:1"]);
});

test("kernel 支持启动取消信号并在取消后回滚已装插件", async () => {
  const ac = new AbortController();
  const cleaned = [];
  const reason = new Error("startup_cancelled");
  await assert.rejects(() => boot([
    {
      name: "first",
      requires: [],
      setup(ctx) {
        ctx.defer(() => { cleaned.push("first"); });
      },
    },
    {
      name: "blocking",
      requires: [],
      async setup(ctx) {
        ctx.defer(() => { cleaned.push("blocking"); });
        ac.abort(reason);
        ctx.signal.throwIfAborted();
      },
    },
  ], { signal: ac.signal }), (err) => err === reason);

  assert.deepEqual(cleaned, ["blocking", "first"]);
});

test("kernel 预取消信号在空插件列表时也会立即中止", async () => {
  const reason = new Error("pre_aborted");
  await assert.rejects(
    () => boot([], { signal: AbortSignal.abort(reason) }),
    (err) => err === reason,
  );
});

test("就绪组等待传递依赖，无法推进时列出阻塞项并按实际顺序回滚", async () => {
  const a = token("A"), b = token("B"), model = token("model"), missing = token("missing");
  const log = [];
  function plugin(name, requires, provides) {
    return { name, requires, setup(ctx) {
      log.push(name);
      if (provides) ctx.provide(provides, true);
      ctx.defer(() => { log.push("close " + name); });
    } };
  }
  await assert.rejects(boot([
    { whenReady: [plugin("consumer", [b]), plugin("middle", [a], b), plugin("source", [model], a),
      plugin("ready1", []), plugin("ready2", []), plugin("unresolved", [missing])] },
    plugin("registry", [], model), plugin("seal", []),
  ]), /unresolved.*missing/);
  const installed = ["ready1", "ready2", "registry", "source", "middle", "consumer", "seal"];
  assert.deepEqual(log, [...installed, ...installed.toReversed().map(n => "close " + n)]);
});
