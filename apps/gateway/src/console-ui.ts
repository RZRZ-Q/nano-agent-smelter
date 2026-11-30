export interface GatewayConsoleHtmlOptions {
  title?: string;
  nonce?: string;
}

export function renderGatewayConsoleHtml({ title = "Smelter 控制台", nonce }: GatewayConsoleHtmlOptions = {}): string {
  if (nonce !== undefined && !/^[A-Za-z0-9+/_-]+={0,2}$/.test(nonce)) {
    throw new Error("控制台 CSP nonce 无效");
  }
  const escapeTitle = title.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  const nonceAttribute = nonce === undefined ? "" : ` nonce="${nonce}"`;
  return String.raw`<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeTitle}</title>
  <style${nonceAttribute}>
    :root { color-scheme: light; --white: #FFFFFF; --blue: #002FA7; --red: #C44536; --ink: #17233B; --muted: #54627B; --line: #D9E1EF; --wash: #F3F6FC; }
    * { box-sizing: border-box; }
    body { margin: 0; color: var(--ink); background: var(--white); font: 1rem/1.55 system-ui, sans-serif; }
    main { max-width: 1240px; margin: 0 auto; padding: 2rem clamp(1rem, 4vw, 3rem) 3rem; }
    header { display: flex; align-items: flex-end; justify-content: space-between; flex-wrap: wrap; gap: 1rem; border-top: .38rem solid var(--blue); padding: 1rem 0; }
    h1, h2, h3, p, pre { margin: 0; }
    h1 { color: var(--blue); font-size: clamp(1.65rem, 4vw, 2.4rem); line-height: 1.2; }
    h2 { font-size: 1.08rem; overflow-wrap: anywhere; }
    h3 { font-size: .95rem; }
    label, small, summary, .status { font-size: .87rem; }
    small, .status, .empty { color: var(--muted); }
    .status { min-height: 1.55rem; margin: 0 0 .8rem; }
    .error { color: var(--red); }
    .layout { display: grid; grid-template-columns: minmax(13.5rem, 1fr) minmax(0, 3fr); grid-template-areas: "sessions chat" "jobs chat"; grid-template-rows: auto 1fr; gap: 1rem; align-items: start; }
    #sessions-panel { grid-area: sessions; }
    #jobs-panel { grid-area: jobs; }
    #chat-panel { grid-area: chat; }
    section { min-width: 0; border: 1px solid var(--line); border-radius: .7rem; padding: 1rem; }
    .heading { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: .55rem; margin-bottom: .8rem; }
    .line { display: flex; align-items: center; flex-wrap: wrap; gap: .5rem; }
    form, .stack { display: grid; gap: .55rem; }
    form + .stack { margin-top: .8rem; }
    input, textarea, button { font: inherit; }
    input, textarea { width: 100%; min-width: 0; border: 1px solid #A9B6CB; border-radius: .35rem; padding: .48rem .62rem; background: var(--white); color: var(--ink); }
    textarea { min-height: 5rem; resize: vertical; }
    #auth input { width: min(13rem, 55vw); }
    button { padding: .4rem .7rem; color: var(--blue); background: var(--white); border: 1px solid currentColor; border-radius: .35rem; cursor: pointer; }
    button:hover { background: var(--wash); }
    button:disabled { opacity: .5; cursor: default; }
    button.primary, button[aria-pressed="true"] { color: var(--white); background: var(--blue); border-color: var(--blue); }
    button.reject { color: var(--red); }
    :focus-visible { outline: 2px solid var(--blue); outline-offset: 2px; }
    summary { cursor: pointer; color: var(--blue); }
    pre, .piece { white-space: pre-wrap; overflow-wrap: anywhere; }
    pre { margin: .35rem 0; padding: .5rem; background: var(--wash); border-radius: .35rem; font-size: .83rem; }
    .session-button { width: 100%; display: grid; text-align: left; overflow-wrap: anywhere; }
    .session-button[aria-pressed="true"] small { color: inherit; }
    .thread { display: grid; gap: .7rem; max-height: min(60vh, 48rem); overflow-y: auto; overscroll-behavior: contain; padding: .2rem .25rem .35rem 0; }
    .message, .card, #stream { padding: .7rem .82rem; border: 1px solid var(--line); border-radius: .45rem; overflow-wrap: anywhere; }
    .message h3, .card h3 { margin-bottom: .3rem; }
    .message.user, #stream { background: var(--wash); }
    .message.user h3, #stream h3 { color: var(--blue); }
    #activity, #approvals, #usage, #composer { margin-top: .8rem; }
    #activity { max-height: 9rem; overflow: auto; }
    #approvals:not(:empty) { border-top: 1px solid var(--line); padding-top: .8rem; }
    .checkpoint { border-left: 3px solid var(--red); }
    [hidden] { display: none !important; }
    @media (max-width: 700px) {
      main { padding-top: 1rem; }
      .layout { grid-template-columns: minmax(0, 1fr); grid-template-areas: "sessions" "chat" "jobs"; }
    }
  </style>
</head>
<body>
  <main>
    <header>
      <div><h1>${escapeTitle}</h1><small id="connection" role="status">连接中…</small></div>
      <form id="auth" autocomplete="off">
        <label for="token">访问令牌</label>
        <div class="line"><input id="token" type="password" placeholder="需要鉴权时填写"><button type="submit">连接</button></div>
      </form>
    </header>
    <p id="status" class="status" role="status"></p>
    <div class="layout">
      <section id="sessions-panel" aria-labelledby="sessions-heading">
        <div class="heading"><h2 id="sessions-heading">会话</h2><button id="refresh" type="button">刷新</button></div>
        <form id="session-form">
          <label for="session-id">按 ID 打开或新建</label>
          <div class="line"><input id="session-id" required placeholder="会话 ID"><button type="submit">打开会话</button></div>
        </form>
        <div id="sessions" class="stack"></div>
      </section>
      <section id="chat-panel" aria-labelledby="chat-heading">
        <div class="heading"><h2 id="chat-heading">会话内容</h2><small id="session-state"></small></div>
        <div class="thread" id="thread" tabindex="0" aria-label="消息记录">
          <div id="messages" class="stack"><p class="empty">打开会话后可查看和发送消息。</p></div>
          <article id="stream" hidden><h3>助手 · 生成中</h3><div id="stream-text" class="piece"></div></article>
        </div>
        <div id="activity" class="stack" aria-label="会话通知"></div>
        <div id="approvals" class="stack" aria-label="待审批"></div>
        <details id="usage" hidden><summary>会话计量</summary><pre id="usage-content"></pre></details>
        <form id="composer">
          <label for="input">消息或斜杠命令</label>
          <textarea id="input" required disabled placeholder="输入消息，或用 /help 查看命令"></textarea>
          <div class="line"><button id="send" class="primary" type="submit" disabled>发送</button></div>
        </form>
      </section>
      <section id="jobs-panel" aria-labelledby="jobs-heading">
        <div class="heading"><h2 id="jobs-heading">调度任务</h2></div>
        <div id="jobs" class="stack"></div>
      </section>
    </div>
  </main>
  <script type="module"${nonceAttribute}>
    const $ = (id) => document.getElementById(id);
    const roles = { user: "你", assistant: "助手", system: "系统", toolResult: "工具结果" };
    const states = { idle: "等待", filtering: "检查条件", running: "运行中", disabled: "停用", completed: "已完成", skipped: "已跳过", failed: "失败", suspended: "等待审批", limited: "达到运行限制", cancelled: "已取消" };
    const sessionStates = { active: "已加载", history: "历史会话", locked: "已锁定", stale: "写锁已过期", corrupt: "日志异常", initializing: "初始化中" };
    const jobReasons = { "pre-filter": "未命中唤醒条件", "max-runs": "达到运行次数上限", cooldown: "冷却中", "job-active": "任务仍在运行", "session-active": "会话仍在运行", capacity: "调度器繁忙" };
    const json = (value) => JSON.stringify(value, null, 2);
    const pathFor = (id) => "/api/sessions/" + encodeURIComponent(id);
    let access = { token: "", controller: new AbortController() };
    let selected = "";
    let sessions = [];
    let latestSessionRead = 0;
    let latestJobsRead = 0;
    const busyApprovals = new Set();
    const busyJobs = new Set();
    const messages = $("messages");
    const activity = $("activity");
    const approvals = $("approvals");
    const input = $("input");
    const thread = $("thread");

    function element(tag, text, className) {
      const node = document.createElement(tag);
      if (text !== undefined) node.textContent = text;
      if (className) node.className = className;
      return node;
    }

    function status(text, error = false) {
      $("status").textContent = text;
      $("status").classList.toggle("error", error);
    }

    function act(operation) {
      const current = access;
      void operation().catch((error) => {
        if (current === access) status(error.message, true);
      });
    }

    async function request(path, current, options = {}) {
      const headers = new Headers(options.headers);
      if (current.token) headers.set("Authorization", "Bearer " + current.token);
      if (options.body) headers.set("Content-Type", "application/json");
      const response = await fetch(path, { ...options, headers, cache: "no-store", signal: current.controller.signal });
      if (!response.ok) {
        const body = await response.json().catch(() => null);
        const error = new Error(body?.error || "请求失败（HTTP " + response.status + "）");
        error.status = response.status;
        throw error;
      }
      return response;
    }

    function post(path, current, body) {
      return request(path, current, { method: "POST", body: body === undefined ? undefined : JSON.stringify(body) }).then((response) => response.json());
    }

    function detail(label, content) {
      const result = element("details");
      result.append(element("summary", label), element("pre", content));
      return result;
    }

    function messageCard(message) {
      const card = element("article", undefined, message.role === "user" ? "message user" : "message");
      const role = roles[message.role] ?? message.role;
      card.append(element("h3", message.toolName ? role + " · " + message.toolName : role));
      if (typeof message.content === "string") card.append(element("div", message.content, "piece"));
      else for (const block of message.content) {
        if (block.type === "text") card.append(element("div", block.text, "piece"));
        if (block.type === "thinking" && block.thinking) card.append(detail("思考", block.thinking));
        if (block.type === "toolCall") card.append(detail("工具调用 · " + block.name, json(block.arguments)));
        if (block.type === "image") card.append(element("small", "图片 · " + block.mimeType));
      }
      if (message.errorMessage) card.append(element("p", message.errorMessage, "error piece"));
      return card;
    }

    function enableComposer() {
      input.disabled = !selected;
      $("send").disabled = !selected;
      for (const button of approvals.querySelectorAll("button")) button.disabled = busyApprovals.has(selected);
    }

    function sessionAction(operation, approval = false) {
      const id = selected;
      const current = access;
      if (!id || (approval && busyApprovals.has(id))) return;
      if (approval) {
        busyApprovals.add(id);
        enableComposer();
      }
      act(async () => {
        try {
          await operation(id, current);
          if (id === selected) await readSession(id, current);
          await readSessions(current);
        } finally {
          if (current === access && approval) {
            busyApprovals.delete(id);
            enableComposer();
          }
        }
      });
    }

    function checkpointCard(checkpoint) {
      const card = element("article", undefined, "card checkpoint stack");
      const actions = element("div", undefined, "line");
      const reason = element("input");
      reason.placeholder = "驳回理由（可选）";
      reason.setAttribute("aria-label", reason.placeholder);
      for (const [action, label] of [["approved", "批准"], ["rejected", "驳回"]]) {
        const button = element("button", label, action === "approved" ? "primary" : "reject");
        button.addEventListener("click", () => sessionAction(async (id, current) => {
          const body = { action };
          if (action === "rejected" && reason.value.trim()) body.reason = reason.value.trim();
          const result = await post(pathFor(id) + "/checkpoints/" + encodeURIComponent(checkpoint.id), current, body);
          if (current === access && id === selected) reportResult(result, "已" + label);
        }, true));
        actions.append(button);
      }
      card.append(element("h3", "待审批 · " + checkpoint.toolName), element("p", checkpoint.reason, "piece"), detail("调用参数", json(checkpoint.args)), reason, actions);
      return card;
    }

    function revealLatest() {
      thread.scrollTop = thread.scrollHeight;
    }

    function clearStream() {
      $("stream-text").textContent = "";
      $("stream").hidden = true;
    }

    function renderSession(snapshot) {
      const list = snapshot?.messages ?? [];
      messages.replaceChildren(...(list.length ? list.map(messageCard) : [element("p", "暂无消息。", "empty")]));
      approvals.replaceChildren(...(snapshot?.pendingCheckpoints ?? []).map(checkpointCard));
      $("usage").hidden = !snapshot?.usage;
      $("usage-content").textContent = snapshot?.usage ? json(snapshot.usage) : "";
      revealLatest();
      enableComposer();
    }

    async function readSession(id, current = access) {
      const revision = ++latestSessionRead;
      let snapshot;
      try {
        snapshot = await (await request(pathFor(id), current)).json();
      } catch (error) {
        if (error.status !== 404) throw error;
      }
      if (current !== access || id !== selected || revision !== latestSessionRead) return;
      $("session-state").textContent = snapshot
        ? snapshot.running ? "运行中" : snapshot.active ? "已加载" : "历史会话"
        : "首次发送时建立会话";
      renderSession(snapshot);
    }

    function showSessions() {
      const list = sessions.map((session) => {
        const button = element("button", undefined, "session-button");
        button.append(element("span", session.sessionId), element("small", session.running ? "运行中" : sessionStates[session.status]));
        button.setAttribute("aria-pressed", String(session.sessionId === selected));
        button.addEventListener("click", () => act(() => openSession(session.sessionId)));
        return button;
      });
      $("sessions").replaceChildren(...(list.length ? list : [element("p", "暂无会话。", "empty")]));
    }

    async function openSession(id) {
      if (!/^[A-Za-z0-9_.-]{1,128}$/.test(id) || id === "." || id === "..") {
        throw new Error("会话 ID 需要 1 至 128 个英文字母、数字、点、下划线或连字符，且不能为 . 或 ..");
      }
      if (id !== selected) {
        selected = id;
        $("session-id").value = id;
        $("chat-heading").textContent = id;
        $("session-state").textContent = "读取中…";
        activity.replaceChildren();
        input.value = "";
        clearStream();
        renderSession(undefined);
        showSessions();
      }
      await readSession(id);
    }

    async function readSessions(current) {
      const result = await (await request("/api/sessions", current)).json();
      if (current !== access) return;
      sessions = result.sessions;
      showSessions();
      if (!selected && sessions.length) await openSession(sessions[0].sessionId);
    }

    function jobCard(job) {
      const card = element("article", undefined, "card stack");
      const schedule = job.cron ?? (job.intervalMs === undefined ? "" : "每 " + job.intervalMs / 1000 + " 秒");
      const state = job.enabled ? states[job.state] ?? job.state : states.disabled;
      const caption = [state, schedule, "已运行 " + job.runs + " 次"].filter(Boolean).join(" · ");
      const tick = element("button", "手动触发");
      tick.disabled = !job.enabled || job.state === "running" || job.state === "filtering" || busyJobs.has(job.id);
      tick.addEventListener("click", () => act(async () => {
        const current = access;
        if (busyJobs.has(job.id)) return;
        busyJobs.add(job.id);
        tick.disabled = true;
        try {
          await post("/api/jobs/" + encodeURIComponent(job.id) + "/tick", current);
          if (access === current) status("已触发调度任务 " + job.id);
        } finally {
          if (access === current) {
            busyJobs.delete(job.id);
            tick.disabled = !job.enabled;
            act(() => readJobs(current));
          }
        }
      }));
      card.append(element("h3", job.name ?? job.id), element("small", job.sessionId), element("p", caption));
      if (job.reason) card.append(element("small", jobReasons[job.reason] ?? job.reason));
      card.append(tick);
      return card;
    }

    async function readJobs(current) {
      const revision = ++latestJobsRead;
      const result = await (await request("/api/jobs", current)).json();
      if (current !== access || revision !== latestJobsRead) return;
      const cards = result.jobs.map(jobCard);
      $("jobs").replaceChildren(...(cards.length ? cards : [element("p", "暂无调度任务。", "empty")]));
    }

    function refresh(current = access) {
      return Promise.all([readSessions(current), readJobs(current), selected && readSession(selected, current)]);
    }

    function notice(text) {
      if (!text) return;
      activity.append(element("p", text, "piece"));
      if (activity.childElementCount > 20) activity.firstElementChild.remove();
      activity.scrollTop = activity.scrollHeight;
    }

    function reportResult(result, fallback) {
      const state = result.run?.status ?? result.status;
      status(states[state] ?? fallback, state === "failed");
    }

    function onEvent(frame) {
      if (frame.type === "scheduler") act(() => readJobs(access));
      if (frame.type === "end") act(() => readSessions(access));
      if (!selected || frame.sessionId !== selected) return;
      if (frame.type === "text") {
        $("stream").hidden = false;
        $("stream-text").textContent += frame.delta;
        revealLatest();
      }
      if (frame.type === "notice") notice(frame.text);
      if (frame.type === "supplement") notice("已追加补充消息。");
      if (frame.type === "message" && frame.message.role === "assistant") clearStream();
      if (frame.type === "message" || frame.type === "end") act(() => readSession(selected));
      if (frame.type === "end") {
        clearStream();
        reportResult(frame.result, "会话已更新");
      }
    }

    async function streamEvents(current) {
      while (current === access) {
        try {
          const response = await request("/api/events", current, { headers: { Accept: "text/event-stream" } });
          if (current !== access) return;
          $("connection").textContent = "已连接实时事件";
          act(() => refresh(current));
          const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
          let buffer = "";
          let data = [];
          try {
            for (;;) {
              const { done, value } = await reader.read();
              if (done || current !== access) break;
              buffer += value;
              const lines = buffer.split(/\r?\n/);
              buffer = lines.pop();
              for (const line of lines) {
                if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
                if (line === "" && data.length) {
                  onEvent(JSON.parse(data.join("\n")));
                  data = [];
                }
              }
            }
          } finally {
            await reader.cancel();
          }
        } catch (error) {
          if (current !== access) return;
          if (error.status === 401 || error.status === 403) {
            $("connection").textContent = "请输入有效的访问令牌";
            return;
          }
        }
        if (current !== access) return;
        clearStream();
        $("connection").textContent = "实时事件中断，正在重连…";
        await new Promise((resolve) => setTimeout(resolve, 2000));
      }
    }

    $("auth").addEventListener("submit", (event) => {
      event.preventDefault();
      access.controller.abort();
      const token = $("token").value.trim();
      $("token").value = "";
      access = { token, controller: new AbortController() };
      busyApprovals.clear();
      busyJobs.clear();
      selected = "";
      sessions = [];
      $("session-id").value = "";
      $("chat-heading").textContent = "会话内容";
      $("session-state").textContent = "";
      $("jobs").replaceChildren();
      activity.replaceChildren();
      input.value = "";
      clearStream();
      renderSession(undefined);
      showSessions();
      status("");
      $("connection").textContent = "连接中…";
      void streamEvents(access);
    });

    $("refresh").addEventListener("click", () => act(() => refresh()));
    $("session-form").addEventListener("submit", (event) => {
      event.preventDefault();
      const id = $("session-id").value.trim();
      if (id) act(() => openSession(id));
    });
    $("composer").addEventListener("submit", (event) => {
      event.preventDefault();
      const text = input.value;
      if (!text.trim()) return;
      sessionAction(async (id, current) => {
        input.value = "";
        status("正在提交…");
        try {
          const result = await post(pathFor(id) + "/messages", current, { text });
          if (current === access && id === selected) {
            if (result.kind === "command" && !result.run && result.text &&
                ![...activity.children].some((entry) => entry.textContent === result.text)) notice(result.text);
            reportResult(result, result.kind === "supplement" ? "已追加补充消息" : "已提交");
          }
        } catch (error) {
          if (current === access && id === selected && !input.value) input.value = text;
          throw error;
        }
      });
    });
    void streamEvents(access);
  </script>
</body>
</html>`;
}
