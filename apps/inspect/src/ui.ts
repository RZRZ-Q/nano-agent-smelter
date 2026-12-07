import type { InspectReport } from "./analyzer.js";

export interface InspectHtmlOptions {
  nonce?: string;
}

export function renderInspectHtml({ nonce }: InspectHtmlOptions = {}): string {
  if (nonce !== undefined && !/^[A-Za-z0-9+/_-]+={0,2}$/.test(nonce)) {
    throw new Error("Inspect CSP nonce 无效");
  }
  const nonceAttribute = nonce === undefined ? "" : ` nonce="${nonce}"`;
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>会话检查器 · Smelter Inspect</title>
  <style${nonceAttribute}>
    :root {
      color-scheme: light;
      --white: #FFFFFF;
      --line: #E5E7EB;
      --blue: #002FA7;
      --warning: #C44536;
      --ink: #141C2E;
      --muted: #535F72;
      --wash: #F6F8FC;
      --blue-wash: #EDF2FF;
      --warning-wash: #FFF2EE;
      --mono: ui-monospace, SFMono-Regular, Consolas, monospace;
    }
    * { box-sizing: border-box; }
    body { margin: 0; color: var(--ink); background: var(--white); font: 15px/1.55 system-ui, sans-serif; }
    main, .masthead-inner { width: min(100% - 2 * clamp(1rem, 4vw, 3.5rem), 1480px); margin-inline: auto; }
    .masthead { border-top: 4px solid var(--blue); border-bottom: 1px solid var(--line); }
    .masthead-inner { display: flex; align-items: center; justify-content: space-between; min-height: 58px; gap: 1rem; }
    .wordmark { color: var(--blue); font-size: .93rem; font-weight: 750; letter-spacing: .01em; }
    .file-picker, .field { display: flex; align-items: center; flex-wrap: wrap; gap: .5rem; }
    .file-picker { min-width: 0; }
    label, .tab { font-size: .83rem; font-weight: 650; }
    select, input, button { font: inherit; }
    select, input, #auth button { min-width: 0; max-width: min(25rem, 66vw); padding: .48rem .65rem; border: 1px solid #B4BDCE; border-radius: .35rem; color: var(--ink); background: var(--white); }
    select:disabled { color: var(--muted); background: var(--wash); }
    #auth { margin-bottom: 1.25rem; }
    :focus-visible { outline: 2px solid var(--blue); outline-offset: 3px; }
    main { padding-block: 1.8rem 3rem; }
    h1, h2, h3, p, pre, dl, dd, ul, ol { margin: 0; }
    h1, h2, h3, pre, code, dd, p, li { overflow-wrap: anywhere; }
    h1 { margin: 0 0 .25rem; font-size: clamp(1.75rem, 4vw, 2.55rem); line-height: 1.12; letter-spacing: -.03em; }
    h2 { font-size: 1.08rem; line-height: 1.35; }
    h3 { font-size: .9rem; }
    p + p { margin-top: .3rem; }
    .status { margin-bottom: 1.25rem; min-height: 1.4rem; }
    .muted, .status, .empty { font-size: .82rem; color: var(--muted); }
    .error, .warning { color: var(--warning); }
    .metric, .panel { border: 1px solid var(--line); border-radius: .55rem; min-width: 0; }
    .metrics { display: grid; grid-template-columns: repeat(6, minmax(0, 1fr)); gap: .65rem; margin-bottom: 1rem; }
    .metric { padding: .85rem 1rem; }
    .metric dt { color: var(--muted); font-size: .8rem; font-weight: 650; }
    .metric dd { margin-top: .14rem; font: 660 clamp(1rem, 2vw, 1.65rem)/1.25 var(--mono); letter-spacing: -.04em; }
    .metric small { display: block; margin-top: .23rem; }
    .section-grid { display: grid; grid-template-columns: minmax(0, 1.16fr) minmax(0, 1fr); gap: 1rem; margin-top: 1rem; align-items: start; }
    .panel { padding: 1rem; }
    #diagnostics-panel { margin-top: 1rem; }
    #diagnostics > .records { margin-block: .6rem; }
    .panel-heading { display: flex; justify-content: space-between; align-items: center; gap: .7rem; margin-bottom: .8rem; flex-wrap: wrap; }
    .panel > .panel-heading + p { margin-bottom: .7rem; }
    .empty { padding: .75rem; border: 1px dashed #CBD2DF; border-radius: .35rem; }
    .chart { display: block; width: 100%; height: auto; margin: .5rem 0 0; }
    .chart text { fill: var(--muted); font: 11px var(--mono); }
    .chart .gridline { stroke: var(--line); }
    .chart .series { fill: none; stroke: var(--blue); stroke-width: 2.5; }
    .chart .point { fill: var(--blue); stroke: var(--white); stroke-width: 1.5; }
    .chart .drop { fill: var(--warning); }
    .chart .selection { fill: none; stroke: var(--blue); stroke-width: 1.5; stroke-dasharray: 3 2; }
    .chart-legend { display: flex; flex-wrap: wrap; gap: 1rem; }
    .chart-legend span::before { content: ""; display: inline-block; width: .55rem; height: .55rem; margin-right: .32rem; border-radius: 50%; background: var(--blue); }
    .chart-legend .drop-legend::before { background: var(--warning); }
    .compare-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: .65rem; }
    .compare-grid h3 { margin-bottom: .35rem; }
    .compare-grid + *, .compact-list { margin-top: .75rem; }
    .compare-card { padding: .6rem .7rem; border-radius: .35rem; background: var(--wash); }
    .diff-line, pre { padding: .55rem .65rem; border-radius: .35rem; background: var(--wash); font: .79rem/1.55 var(--mono); white-space: pre-wrap; }
    .diff-line { height: 100%; padding-block: .65rem; }
    mark { background: #FFD8CE; color: #721F15; font-weight: 700; }
    pre { max-height: 20rem; overflow: auto; }
    code, time { font-family: var(--mono); font-size: .82rem; }
    .tabs { display: flex; gap: .22rem; padding: .18rem; border: 1px solid var(--line); border-radius: .38rem; background: var(--wash); }
    .tab { cursor: pointer; padding: .35rem .55rem; border: 0; border-radius: .25rem; background: transparent; color: var(--muted); }
    .tab[aria-selected="true"] { background: var(--blue); color: var(--white); }
    .records, .tree { padding: 0; list-style: none; }
    .records > li + li, .tree > li + li { border-top: 1px solid var(--line); }
    .records > li, .tree > li { padding: .5rem 0; }
    .records > li:first-child, .tree > li:first-child { padding-top: 0; }
    .records > li:last-child, .tree > li:last-child { padding-bottom: 0; }
    .records .compare-grid { margin-top: .4rem; }
    .record-heading { display: flex; flex-wrap: wrap; align-items: baseline; gap: .3rem .65rem; }
    .record-heading time { color: var(--muted); }
    .tree .tree { margin: .55rem 0 0 .45rem; padding-left: .7rem; border-left: 1px solid #B4BDCE; }
    details { margin-top: .25rem; }
    details summary { color: var(--blue); font-size: .82rem; cursor: pointer; }
    details pre { margin-top: .3rem; }
    .table-wrap { overflow: auto; }
    table { width: 100%; border-collapse: collapse; font-variant-numeric: tabular-nums; font-size: .83rem; }
    caption { text-align: left; }
    th, td { padding: .42rem .5rem; text-align: right; border-bottom: 1px solid var(--line); white-space: nowrap; }
    th:first-child, td:first-child { padding-left: 0; text-align: left; }
    th:last-child, td:last-child { padding-right: 0; }
    tbody tr:last-child > * { border-bottom: 0; }
    thead { color: var(--muted); }
    .budget-chart .bar { fill: var(--blue); }
    .budget-chart .reserve { fill: #617FC8; }
    .budget-chart .limit { fill: var(--line); }
    .budget-chart .overrun { fill: var(--warning); }
    .budget-chart .connector { stroke: #78869F; stroke-dasharray: 3 3; }
    .budget-stats { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: .3rem .65rem; margin-top: .5rem; }
    .visually-hidden { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; border: 0; }
    [hidden] { display: none !important; }
    @media (max-width: 1040px) { .metrics { grid-template-columns: repeat(3, minmax(0, 1fr)); } }
    @media (max-width: 760px) { .section-grid { grid-template-columns: minmax(0, 1fr); } }
    @media (max-width: 520px) {
      .masthead-inner { padding-block: .7rem; align-items: flex-start; flex-direction: column; gap: .45rem; }
      .metrics { grid-template-columns: repeat(2, minmax(0, 1fr)); }
      .compare-grid { grid-template-columns: minmax(0, 1fr); }
    }
  </style>
</head>
<body>
  <header class="masthead">
    <div class="masthead-inner">
      <span class="wordmark">Smelter Inspect</span>
      <div class="file-picker"><label for="file">会话日志</label><select id="file" disabled></select></div>
    </div>
  </header>
  <main>
    <h1>会话检查器</h1>
    <p id="status" class="status" role="status">正在读取会话日志列表…</p>
    <form id="auth" class="field" autocomplete="off" hidden>
      <label for="token">访问令牌</label>
      <input id="token" type="password" required>
      <button type="submit">连接</button>
    </form>
    <div id="report" hidden>
      <dl id="metrics" class="metrics" aria-label="会话关键指标"></dl>
      <div class="section-grid">
        <section class="panel" aria-labelledby="cache-heading">
          <div class="panel-heading"><h2 id="cache-heading">缓存命中趋势</h2></div>
          <div id="cache-chart"></div>
        </section>
        <section class="panel" aria-labelledby="diff-heading">
          <div class="panel-heading">
            <h2 id="diff-heading">前缀差异</h2>
            <div class="field" id="pair-field" hidden><label class="visually-hidden" for="pair">对比轮次</label><select id="pair"></select></div>
          </div>
          <div id="prefix-diff" aria-live="polite"></div>
        </section>
      </div>
      <div class="section-grid">
        <section class="panel" aria-labelledby="compact-heading">
          <div class="panel-heading">
            <h2 id="compact-heading">上下文压缩</h2>
            <div class="tabs" role="tablist" aria-label="压缩视图">
              <button class="tab" id="snapshot-tab" type="button" role="tab" aria-controls="snapshot-panel" aria-selected="true">快照层</button>
              <button class="tab" id="active-tab" type="button" role="tab" aria-controls="active-panel" aria-selected="false" tabindex="-1">Active 层</button>
            </div>
          </div>
          <div id="context-compare" class="compare-grid"></div>
          <div id="snapshot-panel" role="tabpanel" tabindex="0" aria-labelledby="snapshot-tab"></div>
          <div id="active-panel" role="tabpanel" tabindex="0" aria-labelledby="active-tab" hidden></div>
          <div id="compactions" class="compact-list"></div>
        </section>
        <section class="panel" aria-labelledby="governance-heading">
          <div class="panel-heading"><h2 id="governance-heading">治理时间线</h2></div>
          <div id="governance"></div>
        </section>
      </div>
      <div class="section-grid">
        <section class="panel" aria-labelledby="subagents-heading">
          <div class="panel-heading"><h2 id="subagents-heading">子代理树</h2></div>
          <div id="subagents"></div>
        </section>
        <section class="panel" aria-labelledby="evolution-heading">
          <div class="panel-heading"><h2 id="evolution-heading">Evolution 谱系</h2></div>
          <div id="evolution"></div>
        </section>
      </div>
      <div class="section-grid">
        <section class="panel" aria-labelledby="cost-heading">
          <div class="panel-heading"><h2 id="cost-heading">角色费用</h2></div>
          <div id="cost"></div>
        </section>
        <section class="panel" aria-labelledby="budget-heading">
          <div class="panel-heading"><h2 id="budget-heading">预算瀑布</h2></div>
          <div id="budget"></div>
        </section>
      </div>
      <section id="diagnostics-panel" class="panel" aria-labelledby="diagnostics-heading">
        <div class="panel-heading"><h2 id="diagnostics-heading">日志诊断</h2></div>
        <div id="diagnostics"></div>
      </section>
    </div>
  </main>
  <script type="module"${nonceAttribute}>(${inspectPage.toString()})();</script>
</body>
</html>`;
}

// 该函数编译后以内联模块运行，运行期依赖集中在函数内部。
function inspectPage(): void {
  type CacheCurve = InspectReport["cacheCurve"];
  type CacheDiagnostics = InspectReport["cacheDiagnostics"];
  type Diff = InspectReport["prefixDiffs"][number];
  type Subagent = InspectReport["subagents"][number];
  type FileEntry = { id: string; name: string };

  const get = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
  const file = get<HTMLSelectElement>("file");
  const pair = get<HTMLSelectElement>("pair");
  const reportView = get("report");
  const status = get("status");
  const auth = get<HTMLFormElement>("auth");
  const tokenInput = get<HTMLInputElement>("token");
  const submit = auth.querySelector("button")!;
  const number = new Intl.NumberFormat("zh-CN");
  const percent = new Intl.NumberFormat("zh-CN", { style: "percent", maximumFractionDigits: 2 });
  const currency = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 8 });
  const date = new Intl.DateTimeFormat("zh-CN", { dateStyle: "short", timeStyle: "medium" });
  const roleNames = { lead: "主代理", subagent: "子代理", compact: "压缩", vision: "视觉", router: "路由", judge: "评审", evolution: "演化" };
  const timeStates: Record<string, string> = { pending: "等待中", running: "运行中", completed: "已完成", cancelled: "已取消", failed: "失败", limited: "达到限制", suspended: "等待审批", rejected: "已拒绝" };
  let activeLoad: AbortController | undefined;
  let token = "";

  function el<K extends keyof HTMLElementTagNameMap>(tag: K, text?: string, className?: string): HTMLElementTagNameMap[K] {
    const node = document.createElement(tag);
    if (text !== undefined) node.textContent = text;
    if (className) node.className = className;
    return node;
  }

  function svgEl<K extends keyof SVGElementTagNameMap>(tag: K, attrs: Record<string, number | string>, text?: string): SVGElementTagNameMap[K] {
    const node = document.createElementNS("http://www.w3.org/2000/svg", tag);
    for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, String(value));
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function updateStatus(text: string, failed = false): void {
    status.textContent = text;
    status.classList.toggle("error", failed);
  }

  function dataDetail(label: string, data: unknown): HTMLDetailsElement {
    const details = el("details");
    details.append(el("summary", label), el("pre", JSON.stringify(data, null, 2)));
    return details;
  }

  function empty(text: string): HTMLElement {
    return el("p", text, "empty");
  }

  function ratio(value: number | null): string {
    return value == null ? "未知" : percent.format(value);
  }

  function usd(value: number | null): string {
    return value == null ? "—" : currency.format(value);
  }

  function renderMetrics(report: InspectReport): void {
    const { meta, cacheCurve, governance, usage } = report;
    const roles = Object.values(usage.roles);
    const costKnown = roles.some((role) => role.apiUsd !== null);
    const knownCost = roles.reduce((sum, role) => sum + (role.apiUsd ?? 0), 0);
    const unknownCost = roles.reduce((sum, role) => sum + role.unknownCost, 0);
    const awaiting = governance.checkpoints.filter((entry) => entry.action === "suspended").length;
    const decisions = governance.checkpoints.length - awaiting;
    function metric(label: string, value: string, description: string, warn = false): HTMLElement {
      const card = el("div", undefined, "metric");
      const detail = el("dd");
      detail.append(el("small", description, warn ? "warning" : "muted"));
      card.append(el("dt", label), el("dd", value), detail);
      return card;
    }
    get("metrics").replaceChildren(
      metric("日志版本", String(meta.version), meta.isLegacy ? "旧版日志" : "当前格式"),
      metric("模型轮次", number.format(meta.totalTurns), `${number.format(meta.runs.length)} 次运行`),
      metric("缓存命中率", ratio(cacheCurve.overallCacheHitRatio),
        `读取 ${number.format(cacheCurve.totalCacheRead)} · 写入 ${number.format(cacheCurve.totalCacheWrite)} token`),
      metric("已知 API 费用", costKnown ? usd(knownCost) : "无实报", `${number.format(unknownCost)} 次费用未知`, unknownCost > 0),
      metric("工具拒绝", number.format(governance.deniedTools.length), "工具调用被拦截", governance.deniedTools.length > 0),
      metric("审批记录", number.format(governance.checkpoints.length), `${number.format(decisions)} 次决定 · ${number.format(awaiting)} 次请求`),
    );
  }

  function renderCache(
    { points, skippedUnknownUsage, unreportedCache }: CacheCurve,
    diagnostics: CacheDiagnostics,
    selected?: Diff,
  ): void {
    const parent = get("cache-chart");
    const notes = skippedUnknownUsage > 0
      ? [el("p", `已跳过 ${number.format(skippedUnknownUsage)} 条用量未知的回复。`, "muted")]
      : [];
    if (unreportedCache) notes.push(el("p", `${number.format(unreportedCache)} 条回复缺少缓存明细，已从命中率统计中排除。`, "muted"));
    if (diagnostics.transitions.length > 0) {
      const summary = `前缀诊断：已提交前缀断裂 ${number.format(diagnostics.committedBreakCount)} 次 · 仅尾部观察变动 ${number.format(diagnostics.tailOnlyCount)} 次 · 线缆缓存失配 ${number.format(diagnostics.wireCacheMissCount)} 次。`;
      notes.push(el("p", summary, diagnostics.committedBreakCount + diagnostics.wireCacheMissCount > 0 ? "warning" : "muted"));
    }
    if (!points.some(point => point.cacheHitRatio !== null)) {
      parent.replaceChildren(empty("日志中没有可绘制的缓存命中率。"), ...notes);
      return;
    }
    const width = 620;
    const height = 220;
    const left = 48;
    const right = 596;
    const top = 12;
    const bottom = 186;
    const x = (index: number) => points.length === 1 ? (left + right) / 2 : left + index * (right - left) / (points.length - 1);
    const y = (value: number) => bottom - Math.min(1, Math.max(0, value)) * (bottom - top);
    const chart = svgEl("svg", { viewBox: `0 0 ${width} ${height}`, class: "chart", role: "img", "aria-label": `每轮缓存命中率，共 ${points.length} 个计量点` });
    for (const step of [0, .25, .5, .75, 1]) {
      const position = y(step);
      chart.append(svgEl("line", { x1: left, x2: right, y1: position, y2: position, class: "gridline" }));
      chart.append(svgEl("text", { x: left - 8, y: position + 4, "text-anchor": "end" }, ratio(step)));
    }
    chart.append(svgEl("text", { x: left, y: 211 }, "第 1 个计量点"));
    if (points.length > 1) {
      chart.append(svgEl("text", { x: right, y: 211, "text-anchor": "end" }, `第 ${points.length} 个计量点`));
    }
    const marks = document.createDocumentFragment();
    let previous: number | null = null;
    let path = "";
    for (const [index, point] of points.entries()) {
      const amount = point.cacheHitRatio;
      if (amount == null) {
        previous = null;
        continue;
      }
      const cx = x(index);
      const cy = y(amount);
      const dropped = previous !== null && amount < previous;
      const picked = point.callId !== undefined && [selected?.before, selected?.after].some((request) => request?.runId === point.runId && request.callId === point.callId);
      path += `${previous === null ? "M" : " L"}${cx} ${cy}`;
      const circle = svgEl("circle", { cx, cy, r: dropped ? 4.75 : 3.5, class: dropped ? "point drop" : "point" });
      circle.append(svgEl("title", {}, `第 ${index + 1} 个计量点 · ${ratio(amount)} · ${roleNames[point.role]} · ${point.runId}${point.callId ? " / " + point.callId : ""}`));
      marks.append(circle);
      if (picked) marks.append(svgEl("circle", { cx, cy, r: 7.5, class: "selection" }));
      previous = amount;
    }
    chart.append(svgEl("path", { d: path, class: "series" }), marks);
    const legend = el("div", undefined, "chart-legend muted");
    legend.append(el("span", "命中率"), el("span", "较上一个计量点下降", "drop-legend"));
    parent.replaceChildren(...notes, chart, legend);
  }

  function renderDiff(diff: Diff | undefined): void {
    const parent = get("prefix-diff");
    if (!diff) {
      parent.replaceChildren(empty("连续模型请求不足，无法对比前缀。"));
      return;
    }
    const summary = el("p", `共享 ${number.format(diff.sharedPrefixBytes)} 字节 · 前缀复用 ${ratio(diff.prefixReuseRatio)}`, "muted");
    if (diff.firstDivergenceOffset === null) {
      parent.replaceChildren(summary, el("p", "已有前缀完整复用", "muted"));
      return;
    }
    function snippet(label: string, value: string, offset: number | null): HTMLElement {
      const card = el("div");
      const text = el("div", undefined, "diff-line");
      if (offset === null) {
        text.textContent = value || "空片段";
      } else {
        const character = Array.from(value.slice(offset))[0] ?? "";
        const changed = el("mark", character || "∅");
        if (!character) changed.setAttribute("aria-label", "片段结束");
        text.append(el("span", value.slice(0, offset)), changed, el("span", value.slice(offset + character.length)));
      }
      card.append(el("h3", label), text);
      return card;
    }
    const grid = el("div", undefined, "compare-grid");
    grid.append(snippet("前一次请求", diff.beforeSnippet, diff.beforeSnippetOffset), snippet("后一次请求", diff.afterSnippet, diff.afterSnippetOffset));
    parent.replaceChildren(
      summary,
      el("p", `首次分歧 · 消息索引 ${diff.divergedMessageIndex} · 字节偏移 ${number.format(diff.firstDivergenceOffset)}`, "warning muted"),
      grid,
    );
  }

  const tabs = [get<HTMLButtonElement>("snapshot-tab"), get<HTMLButtonElement>("active-tab")];
  function activateTab(index: number): void {
    for (const [tabIndex, tab] of tabs.entries()) {
      const selected = tabIndex === index;
      tab.setAttribute("aria-selected", String(selected));
      tab.tabIndex = selected ? 0 : -1;
    }
    get("snapshot-panel").hidden = index !== 0;
    get("active-panel").hidden = index !== 1;
  }
  for (const [index, tab] of tabs.entries()) {
    tab.addEventListener("click", () => activateTab(index));
    tab.addEventListener("keydown", (event) => {
      const keys = ["ArrowLeft", "ArrowRight", "Home", "End"];
      if (!keys.includes(event.key)) return;
      const next = event.key === "Home" ? 0 : event.key === "End" ? 1 : 1 - index;
      event.preventDefault();
      activateTab(next);
      tabs[next].focus();
    });
  }

  function compareCard(label: string, content: string): HTMLElement {
    const card = el("div", undefined, "compare-card");
    card.append(el("h3", label), el("p", content, "muted"));
    return card;
  }

  function renderContext({ snapshot, activeContext, compactions }: InspectReport["contextView"]): void {
    const measure = (value: typeof activeContext) => `${number.format(value.messageCount)} 条消息 · 约 ${number.format(value.estimatedTokens)} token · ${number.format(value.bytes)} 字节`;
    get("context-compare").replaceChildren(compareCard("持久化快照", measure(snapshot)), compareCard("Active 上下文", measure(activeContext)));
    get("snapshot-panel").replaceChildren(snapshot.messageCount > 0 ? dataDetail("查看快照消息", snapshot.messages) : empty("快照没有消息。"));
    get("active-panel").replaceChildren(activeContext.messageCount > 0 ? dataDetail("查看 Active 消息", activeContext.messages) : empty("Active 上下文没有消息。"));
    const records = el("ol", undefined, "records");
    for (const compact of compactions) {
      const item = el("li");
      const heading = el("div", undefined, "record-heading");
      const reason = compact.reason === "manual" ? "手动压缩" : "自动压缩";
      heading.append(el("strong", reason), el("code", compact.callId), time(compact.timestamp));
      const comparison = el("div", undefined, "compare-grid");
      comparison.append(compareCard("压缩前", `${number.format(compact.tokensBefore)} token`), compareCard("压缩后", `${number.format(compact.tokensAfter)} token`));
      const cut = `消息索引 ${compact.fromMessage} → ${compact.firstRetainedMessage}`;
      const bytes = compact.netReducedBytes >= 0 ? `净减少 ${number.format(compact.netReducedBytes)} 字节` : `净增加 ${number.format(-compact.netReducedBytes)} 字节`;
      const preserved = compact.preservedMessageIndices.length > 0 ? ` · 保留消息索引 ${compact.preservedMessageIndices.join("、")}` : "";
      const summary = el("details");
      summary.append(el("summary", "查看压缩摘要"), el("pre", compact.summary));
      item.append(heading, el("p", `${cut} · ${bytes}${preserved}`, "muted"), comparison, summary);
      records.append(item);
    }
    get("compactions").replaceChildren(compactions.length > 0 ? records : empty("日志中没有压缩记录。"));
    activateTab(0);
  }

  function time(timestamp: number): HTMLTimeElement {
    const value = new Date(timestamp);
    if (!Number.isFinite(value.getTime())) return el("time", "时间超出显示范围");
    const node = el("time", date.format(value));
    node.dateTime = value.toISOString();
    return node;
  }

  function renderGovernance({ timeline }: InspectReport["governance"]): void {
    const list = el("ol", undefined, "records");
    for (const entry of timeline) {
      const item = el("li");
      const heading = el("div", undefined, "record-heading");
      const { kind, data } = entry;
      let reason: string | undefined;
      if (kind === "tool-denied") {
        heading.append(el("strong", "工具拒绝", "warning"), el("code", data.toolName), el("span", data.blockedBy, "muted"));
        reason = data.reason;
      } else if (kind === "checkpoint") {
        const labels = { suspended: "等待审批", approved: "审批通过", rejected: "审批拒绝" };
        heading.append(el("strong", labels[data.action], data.action === "rejected" ? "warning" : undefined), el("code", data.checkpoint.toolName));
        reason = data.reason ?? data.checkpoint.reason;
      } else {
        heading.append(el("strong", "CaMeL"), el("code", data.eventType));
      }
      if (entry.timestamp !== undefined) heading.append(time(entry.timestamp));
      item.append(heading);
      if (reason) item.append(el("p", reason, "muted"));
      item.append(dataDetail(`查看记录 #${entry.recordIndex}`, data));
      list.append(item);
    }
    get("governance").replaceChildren(timeline.length > 0 ? list : empty("日志中没有工具拒绝、审批或 CaMeL 事件。"));
  }

  function renderSubagents(nodes: Subagent[]): void {
    const tree = el("ul", undefined, "tree");
    const childLists = new Map<string, Subagent[]>();
    const childRunIds = new Set(nodes.map((node) => node.childRunId).filter((id) => id !== undefined));
    const rendered = new Set<Subagent>();
    for (const node of nodes) {
      if (node.parentRunId === undefined) continue;
      const children = childLists.get(node.parentRunId) ?? [];
      children.push(node);
      childLists.set(node.parentRunId, children);
    }
    function branch(node: Subagent, parent: HTMLElement): void {
      if (rendered.has(node)) return;
      rendered.add(node);
      const item = el("li");
      const heading = el("div", undefined, "record-heading");
      const label = Object.hasOwn(timeStates, node.status) ? timeStates[node.status] : node.status;
      heading.append(el("strong", node.role ?? "子代理"), el("code", node.id), el("span", label, node.status === "failed" ? "muted warning" : "muted"));
      const ids = [node.parentRunId && `父运行 ${node.parentRunId}`, node.childRunId && `子运行 ${node.childRunId}`, node.childSessionId && `子会话 ${node.childSessionId}`].filter(Boolean);
      const meta = [`${node.turns} 轮`, ...ids];
      if (node.startedAt !== undefined) heading.append(time(node.startedAt));
      item.append(heading, el("p", meta.join(" · "), "muted"));
      if (node.reason) item.append(el("p", node.reason, "muted"));
      if (node.summary) {
        const detail = el("details");
        detail.append(el("summary", "查看子代理摘要"), el("pre", node.summary));
        item.append(detail);
      }
      const children = node.childRunId === undefined ? [] : childLists.get(node.childRunId) ?? [];
      if (children.length > 0) {
        const nested = el("ul", undefined, "tree");
        for (const child of children) branch(child, nested);
        if (nested.childElementCount > 0) item.append(nested);
      }
      parent.append(item);
    }
    for (const node of nodes) {
      if (node.parentRunId === undefined || !childRunIds.has(node.parentRunId)) branch(node, tree);
    }
    for (const node of nodes) branch(node, tree);
    get("subagents").replaceChildren(nodes.length > 0 ? tree : empty("日志中没有子代理记录。"));
  }

  function renderEvolution({ configurations, events }: InspectReport["evolution"]): void {
    const parent = get("evolution");
    parent.replaceChildren();
    if (configurations.length > 0) {
      const lineage = el("ol", undefined, "records");
      for (const [index, config] of configurations.entries()) {
        const item = el("li");
        const label = index === 0 ? `修订 ${config.revision}` : `修订 ${configurations[index - 1].revision} → ${config.revision}`;
        item.append(el("strong", label), dataDetail("查看 Evolution 配置", { evolution: config.evolution, forge: config.forge }));
        lineage.append(item);
      }
      parent.append(lineage);
    }
    if (events.length > 0) parent.append(evolutionEvents(events));
    if (parent.childElementCount === 0) parent.append(empty("会话日志中没有 Evolution 谱系记录。"));
  }

  function evolutionEvents(events: InspectReport["evolution"]["events"]): HTMLElement {
    type Event = (typeof events)[number];
    type Version = { id: string; parent?: Version; events: Event[]; children: Version[] };
    const versions = new Map<string, Version>();
    const selectionVersions = new Map<string, string>();
    const others: Event[] = [];
    const rendered = new Set<Version>();
    const identifier = (value: unknown): string | undefined => typeof value === "string" && value.length > 0 ? value : undefined;
    const nestedId = (value: unknown) => value !== null && typeof value === "object" && "id" in value ? identifier(value.id) : undefined;
    function version(id: string): Version {
      const saved = versions.get(id);
      if (saved) return saved;
      const node = { id, events: [], children: [] };
      versions.set(id, node);
      return node;
    }
    for (const { payload } of events) {
      const hash = identifier(payload.selectionHash);
      const id = identifier(payload.versionId);
      if (hash && id) selectionVersions.set(hash, id);
    }
    for (const entry of events) {
      const { payload } = entry;
      const id = identifier(payload.versionId) ?? identifier(payload.candidateId)
        ?? nestedId(payload.candidate) ?? identifier(payload.to);
      if (!id) {
        others.push(entry);
        continue;
      }
      const node = version(id);
      node.events.push(entry);
      if (node.parent || entry.eventType === "evolution-rolled-back" || payload.status === "rolled-back") continue;
      const baseSelection = identifier(payload.baseSelection);
      const parentId = nestedId(payload.baseline) ?? identifier(payload.from)
        ?? (baseSelection ? selectionVersions.get(baseSelection) : undefined);
      if (parentId && parentId !== id) {
        node.parent = version(parentId);
        node.parent.children.push(node);
      }
    }
    function appendEvent(entry: Event, list: HTMLElement): void {
      const item = el("li");
      const heading = el("div", undefined, "record-heading");
      heading.append(el("strong", entry.eventType));
      const state = identifier(entry.payload.status);
      if (state) heading.append(el("span", state, state === "degraded" ? "warning" : "muted"));
      const origin = identifier(entry.payload.baseSelection);
      if (origin && entry.eventType === "evolution-rolled-back") {
        const previous = selectionVersions.get(origin);
        if (previous) heading.append(el("span", `回退前版本 ${previous}`, "muted"));
      }
      if (entry.runId) heading.append(el("code", entry.runId));
      if (entry.timestamp !== undefined) heading.append(time(entry.timestamp));
      item.append(heading, dataDetail(`查看记录 #${entry.recordIndex}`, entry.payload));
      list.append(item);
    }
    function branch(node: Version, list: HTMLElement): void {
      if (rendered.has(node)) return;
      rendered.add(node);
      const item = el("li");
      item.append(el("code", node.id));
      if (node.events.length > 0) {
        const details = el("ol", undefined, "records");
        for (const entry of node.events) appendEvent(entry, details);
        item.append(details);
      }
      const children = el("ul", undefined, "tree");
      for (const child of node.children) branch(child, children);
      if (children.childElementCount > 0) item.append(children);
      list.append(item);
    }
    const view = el("div");
    const tree = el("ul", undefined, "tree compact-list");
    for (const node of versions.values()) if (!node.parent) branch(node, tree);
    for (const node of versions.values()) branch(node, tree);
    if (tree.childElementCount > 0) view.append(tree);
    if (others.length > 0) {
      const records = el("ol", undefined, "records compact-list");
      for (const entry of others) appendEvent(entry, records);
      view.append(records);
    }
    return view;
  }

  function renderCost({ roles }: InspectReport["usage"]): void {
    const wrapper = el("div", undefined, "table-wrap");
    wrapper.tabIndex = 0;
    wrapper.setAttribute("aria-label", "各角色费用表");
    const table = el("table");
    const header = table.createTHead().insertRow();
    for (const label of ["角色", "请求", "API 实报", "目录估算", "零费率", "费用未知"]) {
      const cell = el("th", label);
      cell.scope = "col";
      header.append(cell);
    }
    const body = table.createTBody();
    for (const role of Object.keys(roleNames) as (keyof typeof roleNames)[]) {
      const row = body.insertRow();
      const label = el("th", roleNames[role]);
      label.scope = "row";
      row.append(label);
      const { requests, apiUsd, catalogUsd, explicitZeroCalls, unknownCost } = roles[role];
      for (const value of [number.format(requests), usd(apiUsd), usd(catalogUsd), number.format(explicitZeroCalls), number.format(unknownCost)]) {
        row.append(el("td", value));
      }
      if (unknownCost > 0) row.lastElementChild?.classList.add("warning");
    }
    wrapper.append(table);
    get("cost").replaceChildren(wrapper);
  }

  function renderBudget(budget: InspectReport["usage"]["budget"]): void {
    const parent = get("budget");
    if (!budget) {
      parent.replaceChildren(empty("日志中没有预算账本记录。"));
      return;
    }
    const { settledUsd, reservedUsd, occupiedUsd, maxUsd, maxRequests, requests, activeInFlight, unsettledTerminal, overrun, frozen } = budget;
    const stages = [
      { label: "已结算", start: 0, end: settledUsd, value: settledUsd, kind: "bar" },
      { label: "待结算预留", start: settledUsd, end: occupiedUsd, value: reservedUsd, kind: "reserve" },
      { label: "合计占用", start: 0, end: occupiedUsd, value: occupiedUsd, kind: overrun ? "overrun" : "bar" },
    ];
    if (maxUsd !== undefined) {
      stages.push({ label: "预算上限", start: 0, end: maxUsd, value: maxUsd, kind: "limit" });
    }
    const max = Math.max(occupiedUsd, maxUsd ?? 0);
    const width = 500;
    const baseline = 115;
    const top = 8;
    const stepWidth = (width - 20) / stages.length;
    const barWidth = stepWidth * .55;
    const y = (amount: number) => max === 0 ? baseline : baseline - amount / max * (baseline - top);
    const chart = svgEl("svg", { viewBox: `0 0 ${width} 142`, class: "chart budget-chart", "aria-hidden": "true" });
    chart.append(svgEl("line", { x1: 10, x2: width - 10, y1: baseline, y2: baseline, class: "gridline" }));
    const labels = el("dl", undefined, "budget-stats muted");
    for (const [index, stage] of stages.entries()) {
      const center = 10 + stepWidth * (index + .5);
      const left = center - barWidth / 2;
      const height = y(stage.start) - y(stage.end);
      const level = y(stage.end);
      chart.append(svgEl("rect", { x: left, y: level, width: barWidth, height, class: stage.kind }));
      if (index < 2) {
        chart.append(svgEl("line", { x1: left + barWidth, x2: left + stepWidth, y1: level, y2: level, class: "connector" }));
      }
      chart.append(svgEl("text", { x: center, y: 134, "text-anchor": "middle" }, stage.label));
      const value = el("div");
      value.append(el("dt", stage.label), el("dd", usd(stage.value)));
      labels.append(value);
    }
    const requestCount = maxRequests === undefined ? number.format(requests) : `${number.format(requests)} / ${number.format(maxRequests)}`;
    parent.replaceChildren(el("p", `${requestCount} 次已预留 · ${activeInFlight} 次进行中 · ${unsettledTerminal} 次待确认`, "muted"), chart, labels);
    if (frozen) {
      parent.append(el("p", overrun ? "预算冻结 · 结算超过预留或额度" : "预算冻结 · 仍有终态调用待确认", "warning"));
    }
  }

  function renderDiagnostics({ lifecycle }: InspectReport): void {
    const { openRuns, orphanToolCalls, orphanToolResults, warnings, configurationRevisions } = lifecycle;
    const nodes: HTMLElement[] = [el("p", `${openRuns.length} 次未结束运行 · ${orphanToolCalls.length} 条孤立工具调用 · ${orphanToolResults.length} 条孤立工具结果 · ${warnings.length} 条警告`, "muted")];
    if (warnings.length > 0) {
      const items = el("ul", undefined, "records");
      for (const { code, message } of warnings) {
        const item = el("li");
        item.append(el("code", code, "warning"), el("p", message, "muted"));
        items.append(item);
      }
      nodes.push(items);
    }
    if (openRuns.length + orphanToolCalls.length + orphanToolResults.length > 0) {
      nodes.push(dataDetail("查看未结束运行与孤立工具记录", { openRuns, orphanToolCalls, orphanToolResults }));
    }
    if (configurationRevisions.length > 0) nodes.push(dataDetail("查看配置修订", configurationRevisions));
    get("diagnostics").replaceChildren(...nodes);
  }

  function renderReport(report: InspectReport, fileName: string): void {
    renderMetrics(report);
    pair.replaceChildren();
    for (const [index, diff] of report.prefixDiffs.entries()) {
      const anchor = (request: Diff["before"]) => `${request.runId} · #${request.index} ${request.role}`;
      const option = el("option", `${anchor(diff.before)} → ${anchor(diff.after)}`);
      option.value = String(index);
      pair.append(option);
    }
    get("pair-field").hidden = report.prefixDiffs.length === 0;
    function compare(): void {
      const diff = report.prefixDiffs[pair.selectedIndex];
      renderDiff(diff);
      renderCache(report.cacheCurve, report.cacheDiagnostics, diff);
    }
    pair.onchange = compare;
    compare();
    renderContext(report.contextView);
    renderGovernance(report.governance);
    renderSubagents(report.subagents);
    renderEvolution(report.evolution);
    renderCost(report.usage);
    renderBudget(report.usage.budget);
    renderDiagnostics(report);
    const { sessionId, source, recordCount } = report.meta;
    updateStatus(`${sessionId} · ${source || fileName} · ${number.format(recordCount)} 条记录`);
    reportView.hidden = false;
  }

  async function request<T>(url: string, signal?: AbortSignal): Promise<T> {
    const response = await fetch(url, {
      cache: "no-store", signal, headers: token ? { Authorization: `Bearer ${token}` } : undefined,
    });
    if (response.status === 401) {
      signal?.throwIfAborted();
      token = "";
      file.disabled = true;
      auth.hidden = false;
      tokenInput.focus();
      throw new Error("请输入有效的访问令牌。");
    }
    if (!response.ok) {
      const data = await response.json().catch(() => null);
      throw new Error(typeof data?.error === "string" ? data.error : `读取失败（HTTP ${response.status}）`);
    }
    return response.json();
  }

  async function loadReport(): Promise<void> {
    activeLoad?.abort();
    const controller = new AbortController();
    activeLoad = controller;
    const fileName = file.selectedOptions[0].text;
    reportView.hidden = true;
    updateStatus(`正在读取 ${fileName}…`);
    try {
      const report = await request<InspectReport>(`/api/report?file=${encodeURIComponent(file.value)}`, controller.signal);
      if (activeLoad === controller) renderReport(report, fileName);
    } catch (error) {
      if (activeLoad === controller) updateStatus(`无法读取 ${fileName}。${error instanceof Error ? error.message : ""}`, true);
    }
  }

  async function loadFiles(): Promise<void> {
    try {
      const { files } = await request<{ files: FileEntry[] }>("/api/files");
      auth.hidden = true;
      file.replaceChildren();
      if (files.length === 0) {
        updateStatus("未发现可检查的会话日志。");
        return;
      }
      for (const { id, name } of files) {
        const option = el("option", name);
        option.value = id;
        file.append(option);
      }
      file.disabled = false;
      await loadReport();
    } catch (error) {
      updateStatus(`无法读取会话日志列表。${error instanceof Error ? error.message : ""}`, true);
    }
  }

  file.addEventListener("change", loadReport);
  auth.addEventListener("submit", async event => {
    event.preventDefault();
    const value = tokenInput.value.trim();
    if (!value || submit.disabled) return;
    token = value;
    tokenInput.value = "";
    submit.disabled = true;
    try {
      await loadFiles();
    } finally {
      submit.disabled = false;
    }
  });
  void loadFiles();
}
