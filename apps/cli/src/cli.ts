import { addAbortListener } from "node:events";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { addAbortSignal, type Readable, type Writable } from "node:stream";
import { CommandsToken, LoopToken, SessionToken, listSessionFiles, type Observer } from "@smelter/core";
import {
  cliHelp, cliUserDirectory, composeApp, parseArgs, runStatusText, type CommandContext,
} from "./composition.js";
import { runTui, type CliInteraction } from "./tui.js";

export interface CliIO {
  stdout?: Writable;
  stderr?: Writable;
  stdin?: Readable;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
}

export async function runCli(argv: readonly string[], io: CliIO = {}): Promise<number> {
  const { stdin = process.stdin, stdout = process.stdout, stderr = process.stderr, env = process.env } = io;
  const controller = new AbortController();
  const signal = io.signal ? AbortSignal.any([controller.signal, io.signal]) : controller.signal;
  let interrupted: number | undefined;
  let cancelPlainTurn: (() => void) | undefined;
  const onSigint = () => {
    if (cancelPlainTurn) {
      cancelPlainTurn();
      return;
    }
    interrupted ??= 130;
    controller.abort();
  };
  const onSigterm = () => { interrupted ??= 143; controller.abort(); };
  process.on("SIGINT", onSigint);
  process.on("SIGTERM", onSigterm);

  let pipeClosed = false;
  let outputError: Error | undefined;
  const brokenStreams = new Set<Writable>();
  function failOutput(stream: Writable, error: Error) {
    brokenStreams.add(stream);
    if ((error as NodeJS.ErrnoException).code === "EPIPE") pipeClosed = true;
    else outputError ??= error;
    controller.abort(error);
  }
  const listeners = [...new Set([stdout, stderr])].map((stream) => {
    const listener = (error: Error) => failOutput(stream, error);
    stream.on("error", listener);
    return { stream, listener };
  });
  function write(stream: Writable, text: string): Promise<void> {
    if (pipeClosed || brokenStreams.has(stream)) return Promise.resolve();
    return new Promise((done) => {
      try {
        stream.write(text, (error) => { if (error) failOutput(stream, error); done(); });
      } catch (error) {
        failOutput(stream, error instanceof Error ? error : new Error(String(error)));
        done();
      }
    });
  }
  const tell = (text: string) => write(stdout, text);
  const warn = (text: string) => write(stderr, text);

  async function execute(): Promise<number> {
    signal.throwIfAborted();
    const config = parseArgs(argv);
    if (config.help) {
      await tell(cliHelp);
      return 0;
    }
    if (config.version) {
      await tell("0.1.0\n");
      return 0;
    }
    if (config.listSessions) {
      const { sessions, entries, excluded } = await listSessionFiles(config.cwd ?? process.cwd(), resolve(cliUserDirectory(env), "sessions"));
      signal.throwIfAborted();
      await tell(sessions.length ? sessions.map(({ path, header, model }) =>
        `${path}\t${header.createdAt}\t${model.provider}/${model.id}`).join("\n") + "\n" : "当前工作目录没有可续接的会话。\n");
      for (const entry of [...entries.filter((item) => item.status !== "ready"), ...excluded]) {
        await warn(`${entry.path}：${entry.message}\n`);
      }
      return 0;
    }

    let prompt = config.prompt;
    if (prompt === "-" || (config.print && prompt === undefined)) {
      if (prompt === undefined && (stdin as NodeJS.ReadStream).isTTY) {
        throw new Error("--print 需要提示词，可用 --prompt - 从标准输入读取");
      }
      prompt = "";
      for await (const chunk of addAbortSignal(signal, stdin).setEncoding("utf8")) prompt += chunk;
      signal.throwIfAborted();
    }

    const app = await composeApp(config, { env, signal });
    try {
      signal.throwIfAborted();
      const loop = app.get(LoopToken);
      const session = app.get(SessionToken);
      const commands = app.get(CommandsToken);
      let exiting = false;
      const interaction: CliInteraction = {
        get exiting() { return exiting; },
        async submit(text, observer) {
          signal.throwIfAborted();
          const slash = /^\s*\/(\S+)(?:\s+([\s\S]*))?$/.exec(text);
          if (!slash) {
            await loop.run(text, observer, { signal });
            return;
          }
          const command = commands.get(slash[1]);
          if (!command) throw new Error(`未知命令 /${slash[1]}，可用 /help 查看命令`);
          const context: CommandContext = {
            session, loop, args: slash[2] ?? "", write: (message) => observer.notice(command.name, message),
            observer, exit: () => { exiting = true; },
          };
          await command.run(context);
        },
        supplement: (text) => loop.supplement(text),
        cancel: () => loop.cancel(),
      };
      let runCode = 0;
      let streamed = false;
      const plainObserver: Observer = {
        text(delta) { streamed = true; return tell(delta); },
        notice(_owner, text) { return tell(text.endsWith("\n") ? text : `${text}\n`); },
        async message(message) {
          if (message.role !== "assistant") return;
          const text = message.content.flatMap((block) => block.type === "text" ? [block.text] : []).join("");
          if (streamed) await tell("\n");
          else if (text) await tell(`${text}\n`);
          streamed = false;
        },
        async end(result) {
          if (streamed) await tell("\n");
          streamed = false;
          if (result.status !== "completed") await warn(`${runStatusText(result)}\n`);
          runCode = result.status === "cancelled" ? 130 : result.status === "failed" || result.status === "limited" ? 1 : 0;
        },
      };
      if (prompt !== undefined) {
        await interaction.submit(prompt, plainObserver);
        return runCode;
      }

      const input = stdin as NodeJS.ReadStream;
      const output = stdout as NodeJS.WriteStream;
      if (!config.plain && input.isTTY && output.isTTY) {
        return await runTui(interaction, { stdin: input, stdout: output, signal, initialMessages: session.activeContext() });
      }

      const terminal = Boolean(input.isTTY && output.isTTY);
      const lines = createInterface({ input: stdin, output: terminal ? stdout : undefined, terminal });
      const abort = addAbortListener(signal, () => lines.close());
      lines.on("SIGINT", onSigint);
      try {
        if (terminal) lines.prompt();
        for await (const line of lines) {
          if (signal.aborted) break;
          if (line.trim()) {
            try {
              cancelPlainTurn = interaction.cancel;
              await interaction.submit(line, plainObserver).finally(() => { cancelPlainTurn = undefined; });
            } catch (error) {
              if (signal.aborted) throw error;
              await warn(`${error instanceof Error ? error.message : String(error)}\n`);
            }
          }
          if (interaction.exiting) break;
          if (terminal && !signal.aborted) lines.prompt();
        }
      } finally {
        abort[Symbol.dispose]();
        lines.off("SIGINT", onSigint);
        lines.close();
      }
      return 0;
    } finally {
      await app.close();
    }
  }

  try {
    let code = 1;
    try {
      code = await execute();
    } catch (error) {
      if (!signal.aborted || error instanceof AggregateError) {
        await warn(`${error instanceof Error ? error.message : String(error)}\n`);
      }
    }
    if (outputError) await warn(`输出失败：${outputError.message}\n`);
    // write 回调可能先于流的 error 事件。保留监听器直到该轮事件派发完成。
    await new Promise<void>((done) => setImmediate(done));
    if (pipeClosed) return 0;
    if (outputError) return 1;
    return interrupted ?? (io.signal?.aborted ? 130 : code);
  } finally {
    for (const { stream, listener } of listeners) stream.off("error", listener);
    process.off("SIGINT", onSigint);
    process.off("SIGTERM", onSigterm);
  }
}
