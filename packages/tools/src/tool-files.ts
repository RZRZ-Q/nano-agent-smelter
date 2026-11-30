import { resolve } from "node:path";
import { ResourcesToken, ToolsToken, type ExecutionDomain } from "@smelter/core";
import type { Plugin } from "@smelter/kernel";

const fileLimit = 1024 * 1024;
const pageLimit = 32 * 1024;
const pathSchema = { type: "string", minLength: 1 };

function checkPath(path: unknown): asserts path is string {
  if (typeof path !== "string" || !path || path.includes("\0")) {
    throw new Error("path 须为不含 NUL 的非空路径");
  }
}

function decodeUtf8(decoder: TextDecoder, bytes?: Buffer, stream = false) {
  try {
    return decoder.decode(bytes, { stream });
  } catch (cause) {
    throw new Error("文件必须是有效的 UTF-8 文本", { cause });
  }
}

async function* readChunks(domain: ExecutionDomain, path: string, signal: AbortSignal): AsyncIterable<Buffer> {
  const streaming = domain as ExecutionDomain & {
    readChunks?(path: string, signal: AbortSignal): AsyncIterable<Buffer>;
  };
  if (streaming.readChunks) {
    yield* streaming.readChunks(path, signal);
    return;
  }
  const bytes = await domain.readBytes(path, fileLimit + 1, signal);
  const end = Math.min(fileLimit, bytes.length);
  for (let offset = 0; offset < end; offset += 64 * 1024) {
    yield bytes.subarray(offset, Math.min(end, offset + 64 * 1024));
  }
  if (bytes.length > fileLimit) throw new Error("当前执行域的有界读取已达 1 MiB，需要流式读取才能继续分页");
}

export function readPlugin(options: { readOnlyMode?: boolean; withResources?: boolean } = {}): Plugin {
  return {
    name: "read",
    // 内核只支持必需依赖，装配方显式选择是否绑定资源服务。
    requires: options.withResources ? [ToolsToken, ResourcesToken] : [ToolsToken],
    setup(ctx) {
      const resources = options.withResources ? ctx.get(ResourcesToken) : undefined;
      ctx.defer(ctx.get(ToolsToken).register(ctx.name, {
        schema: {
          name: "read",
          description: "流式分页读取 UTF-8 普通文件，最多返回 32 KiB。长单行按返回的行、列续读。",
          parameters: {
            type: "object", required: ["path"], additionalProperties: false,
            properties: {
              path: pathSchema,
              start_line: { type: "integer", minimum: 1, default: 1 },
              start_column: { type: "integer", minimum: 1, default: 1, description: "首行从此列起读，按 Unicode 码点从 1 计数。" },
              max_lines: { type: "integer", minimum: 1, default: 200 },
              line_numbers: { type: "boolean", default: false },
            },
          },
        },
        effects: { readOnly: true, concurrencySafe: true },
        async execute(args, { cwd, domain, signal }) {
          const { path, start_line = 1, start_column = 1, max_lines = 200, line_numbers = false } = args as {
            path: string; start_line?: number; start_column?: number; max_lines?: number; line_numbers?: boolean;
          };
          checkPath(path);
          if ([start_line, start_column, max_lines].some((value) => !Number.isSafeInteger(value) || value < 1)
              || typeof line_numbers !== "boolean") {
            throw new Error("read 的行号、列号与行数须为正整数，line_numbers 须为布尔值");
          }
          signal.throwIfAborted();
          const requested = resolve(cwd, path);
          const override = await resources?.readOverride(requested, signal);
          const target = override ? requested : await domain.resolvePath(path, cwd);
          // 留出续读坐标、行范围与目录规则提示的空间。
          const body = Buffer.alloc(pageLimit - 512);
          let size = 0;
          let line = 1;
          let column = 1;
          let started = false;
          let selected = 0;
          let outputTruncated = false;
          let laterLines = false;
          const consume = (text: string) => {
            let offset = 0;
            while (offset < text.length) {
              const newline = text.indexOf("\n", offset);
              const end = newline < 0 ? text.length : newline;
              if (line - start_line >= max_lines) {
                laterLines = true;
                return;
              }
              if (line >= start_line) {
                if (!started) {
                  const prefix = `${selected ? "\n" : ""}${line_numbers ? `${line}: ` : ""}`;
                  if (Buffer.byteLength(prefix) > body.length - size) {
                    outputTruncated = true;
                    return;
                  }
                  size += body.write(prefix, size);
                  selected++;
                  started = true;
                }
                // 解码器负责跨块 UTF-8，for-of 保持每个 Unicode 码点完整。
                for (const character of text.slice(offset, end)) {
                  if (line !== start_line || column >= start_column) {
                    if (Buffer.byteLength(character) > body.length - size) {
                      outputTruncated = true;
                      return;
                    }
                    size += body.write(character, size);
                  }
                  column++;
                }
              }
              if (newline >= 0) {
                line++;
                column = 1;
                started = false;
              }
              offset = end + 1;
            }
          };

          const decoder = new TextDecoder("utf-8", { fatal: true });
          const chunks = override ? [Buffer.from(override.text)] : readChunks(domain, target, signal);
          for await (const bytes of chunks) {
            signal.throwIfAborted();
            if (bytes.includes(0)) throw new Error("read 拒绝包含 NUL 的二进制文件");
            consume(decodeUtf8(decoder, bytes, true));
            if (outputTruncated || laterLines) break;
          }
          if (!outputTruncated && !laterLines) consume(decodeUtf8(decoder));
          signal.throwIfAborted();
          const next = outputTruncated || laterLines ? { next_start_line: line, next_start_column: column } : undefined;
          const range = selected ? `${start_line}-${start_line + selected - 1}` : "空范围";
          const continuation = next ? `；续读 start_line=${line}, start_column=${column}` : "";
          const summary = `行范围：${range}；${next ? "已截断" : "未截断"}` +
            `${outputTruncated ? "（输出上限 32 KiB）" : ""}${continuation}` +
            `${start_column > 1 ? `；起始列：${start_column}（Unicode 码点）` : ""}` +
            `${line_numbers ? "；行号前缀不属于正文" : ""}`;
          const instructions = (await resources?.readInstructions(target, signal))?.sources;
          const notice = instructions?.length ? "已发现新的目录指令，来源见 details.instructions。下一请求加载规则。\n" : "";
          return {
            content: [{ type: "text", text: `${notice}${summary}\n${body.toString("utf8", 0, size)}` }],
            ...(next || override || instructions?.length ? { details: {
              ...next,
              ...(override ? { resource: { path: target, hash: override.hash } } : {}),
              ...(instructions?.length ? { instructions } : {}),
            } } : {}),
          };
        },
      }));
    },
  };
}

export function editPlugin(): Plugin {
  return {
    name: "edit",
    requires: [ToolsToken],
    setup(ctx) {
      ctx.defer(ctx.get(ToolsToken).register(ctx.name, {
        schema: {
          name: "edit",
          description: "精确替换 UTF-8 文件中唯一一处 old_text，替换前后均最多 1 MiB。",
          parameters: {
            type: "object", required: ["path", "old_text", "new_text"], additionalProperties: false,
            properties: { path: pathSchema, old_text: { type: "string", minLength: 1 }, new_text: { type: "string" } },
          },
        },
        effects: { readOnly: false, concurrencySafe: false },
        async execute(args, { cwd, domain, signal }) {
          const { path, old_text, new_text } = args as { path: string; old_text: string; new_text: string };
          checkPath(path);
          if (typeof old_text !== "string" || !old_text || typeof new_text !== "string") {
            throw new Error("edit 需要非空 old_text 与字符串 new_text");
          }
          if (old_text.includes("\0") || new_text.includes("\0")) throw new Error("edit 拒绝包含 NUL 的文本");
          signal.throwIfAborted();
          const target = await domain.resolvePath(path, cwd);
          const source = await domain.readBytes(target, fileLimit + 1, signal);
          if (source.length > fileLimit) throw new Error("edit 源文件超过 1 MiB，未修改");
          if (source.includes(0)) throw new Error("edit 拒绝包含 NUL 的二进制文件");
          const text = decodeUtf8(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }), source);
          const index = text.indexOf(old_text);
          if (index < 0) throw new Error("edit 未找到 old_text，未修改");
          if (text.indexOf(old_text, index + 1) >= 0) throw new Error("edit 找到多处 old_text，未修改");
          const replacement = Buffer.from(text.slice(0, index) + new_text + text.slice(index + old_text.length));
          if (replacement.length > fileLimit) throw new Error("edit 替换后文件超过 1 MiB，未修改");
          signal.throwIfAborted();
          await domain.writeBytes(target, replacement, signal);
          return { content: [{ type: "text", text: `已替换 1 处：${target}（${replacement.length} 字节）` }] };
        },
      }));
    },
  };
}

export function writePlugin(): Plugin {
  return {
    name: "write",
    requires: [ToolsToken],
    setup(ctx) {
      ctx.defer(ctx.get(ToolsToken).register(ctx.name, {
        schema: {
          name: "write",
          description: "创建或覆盖 UTF-8 文件，内容最多 1 MiB，父目录必须存在。",
          parameters: {
            type: "object", required: ["path", "content"], additionalProperties: false,
            properties: { path: pathSchema, content: { type: "string" } },
          },
        },
        effects: { readOnly: false, concurrencySafe: false },
        async execute(args, { cwd, domain, signal }) {
          const { path, content } = args as { path: string; content: string };
          checkPath(path);
          if (typeof content !== "string") throw new Error("write 需要字符串 content");
          if (Buffer.byteLength(content) > fileLimit) throw new Error("write 内容超过 1 MiB，未写入");
          signal.throwIfAborted();
          const target = await domain.resolvePath(path, cwd);
          const data = Buffer.from(content);
          await domain.writeBytes(target, data, signal);
          return { content: [{ type: "text", text: `已写入：${target}（${data.length} 字节）` }] };
        },
      }));
    },
  };
}
