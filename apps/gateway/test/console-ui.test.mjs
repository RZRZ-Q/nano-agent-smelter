import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { runInNewContext } from "node:vm";
import { renderGatewayConsoleHtml } from "../dist/console-ui.js";

class Element {
  children = [];

  addEventListener() {}
  append(...children) { this.children.push(...children); }
  replaceChildren(...children) { this.children = children; }
}

test("实时调度刷新忽略晚到的旧任务状态", async () => {
  const elements = new Map();
  const pendingReads = [];
  const events = new TransformStream();
  const writer = events.writable.getWriter();
  const encoder = new TextEncoder();
  const script = renderGatewayConsoleHtml().match(/<script type="module">([\s\S]*?)<\/script>/)[1];
  runInNewContext(script, {
    AbortController, Headers, TextDecoderStream,
    document: {
      createElement: () => new Element(),
      getElementById(id) {
        if (!elements.has(id)) elements.set(id, new Element());
        return elements.get(id);
      },
    },
    fetch(path) {
      if (path === "/api/events") return new Response(events.readable);
      if (path === "/api/sessions") return Response.json({ sessions: [] });
      assert.equal(path, "/api/jobs");
      const { promise, resolve } = Promise.withResolvers();
      pendingReads.push(resolve);
      return promise;
    },
  });

  function respond(index, state) {
    pendingReads[index](Response.json({ jobs: [{ id: "report", sessionId: "daily", enabled: true, state, runs: 1 }] }));
  }

  function renderedJob() {
    const [card] = elements.get("jobs").children;
    const [, , caption, tick] = card.children;
    return [caption.textContent, tick.disabled];
  }

  await setImmediate();
  assert.equal(pendingReads.length, 1);
  respond(0, "idle");
  const event = encoder.encode('data: {"type":"scheduler"}\n\n');
  await writer.write(event);
  await writer.write(event);
  await setImmediate();
  assert.equal(pendingReads.length, 3);

  respond(2, "completed");
  await setImmediate();
  assert.deepEqual(renderedJob(), ["已完成 · 已运行 1 次", false]);

  respond(1, "filtering");
  await setImmediate();
  assert.deepEqual(renderedJob(), ["已完成 · 已运行 1 次", false]);
});
