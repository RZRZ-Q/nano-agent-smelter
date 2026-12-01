import {
  Container, Editor, ProcessTerminal, StdinBuffer, Text, TuiMainScreen,
  matchesKey, stripTerminalSequences, type Terminal,
} from "@earendil-works/pi-tui";
import type { ConversationMessage, Observer } from "@smelter/core";

export interface CliInteraction {
  submit(text: string, observer: Observer): Promise<void>;
  supplement(text: string): Promise<unknown>;
  cancel(): void;
  readonly exiting: boolean;
}

function streamTerminal(stdin: NodeJS.ReadStream, stdout: NodeJS.WriteStream): Terminal {
  const wasRaw = stdin.isRaw;
  const buffer = new StdinBuffer();
  const read = (data: string) => buffer.process(data);
  const write = (data: string) => { stdout.write(data); };
  let resize: (() => void) | undefined;
  return {
    start(onInput, onResize) {
      resize = onResize;
      buffer.on("data", onInput);
      buffer.on("paste", text => onInput(`\x1b[200~${text}\x1b[201~`));
      stdin.setRawMode(true);
      stdin.setEncoding("utf8");
      stdin.on("data", read);
      stdout.on("resize", resize);
      write("\x1b[?2004h");
      stdin.resume();
    },
    stop() {
      stdin.off("data", read);
      if (resize) stdout.off("resize", resize);
      buffer.destroy();
      stdin.pause();
      stdin.setRawMode(wasRaw);
      write("\x1b[?2004l");
    },
    async drainInput() {},
    write,
    get columns() { return stdout.columns || 80; },
    get rows() { return stdout.rows || 24; },
    kittyProtocolActive: false,
    moveBy(lines) {
      if (lines) write(`\x1b[${Math.abs(lines)}${lines > 0 ? "B" : "A"}`);
    },
    hideCursor() { write("\x1b[?25l"); },
    showCursor() { write("\x1b[?25h"); },
    clearLine() { write("\x1b[K"); },
    clearFromCursor() { write("\x1b[J"); },
    clearScreen() { write("\x1b[2J\x1b[H"); },
    setTitle(title) { write(`\x1b]0;${title}\x07`); },
    setProgress(active) { write(active ? "\x1b]9;4;3\x07" : "\x1b]9;4;0\x07"); },
  };
}

function clean(text: string): string {
  return stripTerminalSequences(text).replace(/\r\n?/g, "\n").replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");
}

function contentText(content: ConversationMessage["content"]): string {
  return typeof content === "string" ? content : content
    .flatMap(block => block.type === "text" ? [block.text] : []).join("\n");
}

export async function runTui(
  interaction: CliInteraction,
  { stdin, stdout, signal, initialMessages = [] }: {
    stdin: NodeJS.ReadStream;
    stdout: NodeJS.WriteStream;
    signal: AbortSignal;
    initialMessages?: readonly ConversationMessage[];
  },
): Promise<number> {
  if (signal.aborted) return 130;
  const terminal = stdin === process.stdin && stdout === process.stdout
    ? new ProcessTerminal() : streamTerminal(stdin, stdout);
  const raw = stdin.isRaw;
  let finish!: (code: number) => void;
  const exit = new Promise<number>(resolve => { finish = resolve; });
  const pending = new Set<Promise<void>>();
  let stopping = false;
  let failure: { error: unknown } | undefined;
  let submitting = 0;
  let cancelling = false;
  let draftRevision = 0;

  function stop(code: number) {
    if (stopping) return;
    stopping = true;
    try { interaction.cancel(); } catch (error) { failure ??= { error }; }
    finish(code);
  }
  function fail(error: unknown) {
    failure ??= { error };
    stop(1);
  }
  function abort() { stop(130); }

  // Pi 也从定时器发起渲染，渲染异常要走同一条终端清理路径。
  class Screen extends TuiMainScreen {
    protected override doRender() {
      if (failure) return;
      try { super.doRender(); } catch (error) { fail(error); }
    }
  }
  const startTerminal = terminal.start.bind(terminal);
  terminal.start = (input, resize) => startTerminal(data => {
    try { input(data); } catch (error) { fail(error); }
  }, resize);
  const screen = new Screen(terminal, true);
  const history = new Container();
  const status = new Text("就绪", 1, 0);
  const color = (text: string) => text;
  const editor = new Editor(screen, {
    borderColor: color,
    selectList: { selectedPrefix: color, selectedText: color, description: color, scrollInfo: color, noMatch: color },
  });
  screen.addChild(new Text("smelter · /help 查看命令 · Ctrl-C 取消或退出", 1, 1));
  screen.addChild(history);
  screen.addChild(status);
  screen.addChild(editor);
  screen.setFocus(editor);

  function note(text: string) {
    history.addChild(new Text(clean(text), 1, 0));
    screen.requestRender();
  }
  function observer(): Observer {
    let view: Text | undefined;
    let streamed = "";
    function assistant(text: string) {
      if (!view) {
        view = new Text("", 1, 0);
        history.addChild(view);
      }
      view.setText(`助手\n${clean(text)}`);
      screen.requestRender();
    }
    return {
      text(delta) {
        streamed += delta;
        assistant(streamed);
      },
      notice(owner, text) { note(`[${owner}] ${text}`); },
      message(message) {
        if (message.role === "user") {
          note(`你\n${contentText(message.content)}`);
        } else if (message.role === "assistant") {
          const text = contentText(message.content);
          if (text || view) assistant(text || streamed);
          view = undefined;
          streamed = "";
          for (const block of message.content) {
            if (block.type === "toolCall") note(`▶ ${block.name} ${JSON.stringify(block.arguments)}`);
          }
        } else {
          const text = contentText(message.content);
          note(`${message.isError ? "✗" : "✓"} ${message.toolName}${text ? `\n${text}` : ""}`);
        }
      },
      end(result) {
        if (result.status === "completed") return;
        const state = { cancelled: "已取消", limited: "达到限制", failed: "失败", suspended: "等待审批" }[result.status];
        const detail = result.reason ?? result.checkpoint?.id;
        note(`任务${state}${detail ? `：${detail}` : ""}`);
      },
    };
  }

  editor.onChange = () => { draftRevision++; };
  editor.onSubmit = text => {
    if (stopping || !text.trim()) return;
    const supplement = submitting > 0 && !text.trimStart().startsWith("/");
    if (supplement) editor.setText(text);
    const submittedRevision = draftRevision;
    if (!supplement) {
      submitting++;
      status.setText("运行中 · Ctrl-C 取消");
    }
    const task = Promise.resolve().then(async () => {
      try {
        if (supplement) {
          await interaction.supplement(text);
          // 迟到的接收确认只清除仍属于本次提交的草稿。
          if (draftRevision === submittedRevision) editor.setText("");
          note("补充已保存，将在下一请求边界生效。");
        } else {
          await interaction.submit(text, observer());
        }
        editor.addToHistory(text);
        if (interaction.exiting) stop(0);
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        if (!supplement && draftRevision === submittedRevision) editor.setText(text);
        note(`${supplement ? "补充未接收" : "执行失败"}：${reason}\n${text}`);
      }
    }).catch(fail).finally(() => {
      pending.delete(task);
      if (!supplement && --submitting === 0) {
        cancelling = false;
        status.setText("就绪");
      }
      screen.requestRender();
    });
    pending.add(task);
  };
  screen.addInputListener(data => {
    if (stopping) return { consume: true };
    if (matchesKey(data, "ctrl+c")) {
      if (submitting && !cancelling) {
        cancelling = true;
        interaction.cancel();
        status.setText("取消中 · 再按 Ctrl-C 退出");
        screen.requestRender();
      } else stop(130);
      return { consume: true };
    }
    if (matchesKey(data, "ctrl+d") && !editor.getText()) {
      stop(0);
      return { consume: true };
    }
  });

  signal.addEventListener("abort", abort, { once: true });
  stdin.on("error", fail);
  stdout.on("error", fail);
  let code: number;
  try {
    const historyObserver = observer();
    for (const message of initialMessages) historyObserver.message?.(message);
    screen.start();
    code = await exit;
    if (!failure) {
      await Promise.all(pending);
      screen.renderNow();
      if (!failure) await terminal.drainInput();
    }
  } finally {
    try {
      try { screen.stop(); } catch (error) {
        try { terminal.showCursor(); } finally { terminal.stop(); }
        throw error;
      }
      if (!stdout.destroyed) {
        await new Promise<void>((resolve, reject) => {
          stdout.write("", error => { if (error) reject(error); else resolve(); });
        });
      }
    } finally {
      try {
        stdin.pause();
        if (stdin.isRaw !== raw) stdin.setRawMode(raw);
      } finally {
        signal.removeEventListener("abort", abort);
        stdin.off("error", fail);
        stdout.off("error", fail);
      }
    }
  }
  if (failure) throw failure.error;
  return code;
}
