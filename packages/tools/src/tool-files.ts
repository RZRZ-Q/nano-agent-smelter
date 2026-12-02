import { resolve } from "node:path";
import { ResourcesToken, ToolsToken, type ExecutionEnvironment } from "@smelter/core";
import type { Plugin } from "@smelter/kernel";

const fileLimit = 1024 * 1024;
const pageLimit = 32 * 1024;
const pathSchema = { type: "string", minLength: 1 };
const oldTextSchema = { type: "string", minLength: 1 };
const newTextSchema = { type: "string" };
const singleEditFields = [["oldText", "newText"], ["old_text", "new_text"], ["old_string", "new_string"]] as const;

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

async function* readChunks(environment: ExecutionEnvironment, path: string, signal: AbortSignal): AsyncIterable<Buffer> {
  const streaming = environment as ExecutionEnvironment & {
    readChunks?(path: string, signal: AbortSignal): AsyncIterable<Buffer>;
  };
  if (streaming.readChunks) {
    yield* streaming.readChunks(path, signal);
    return;
  }
  const bytes = await environment.readBytes(path, fileLimit + 1, signal);
  const end = Math.min(fileLimit, bytes.length);
  for (let offset = 0; offset < end; offset += 64 * 1024) {
    yield bytes.subarray(offset, Math.min(end, offset + 64 * 1024));
  }
  if (bytes.length > fileLimit) throw new Error("当前执行环境的有界读取已达 1 MiB，需要流式读取才能继续分页");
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
              offset: { type: "integer", minimum: 1, description: "从第几行起读，等同于 start_line，默认 1。" },
              limit: { type: "integer", minimum: 1, description: "最多读取多少行，等同于 max_lines，默认 200。" },
              start_line: { type: "integer", minimum: 1, default: 1 },
              start_column: { type: "integer", minimum: 1, default: 1, description: "首行从此列起读，按 Unicode 码点从 1 计数。" },
              max_lines: { type: "integer", minimum: 1, default: 200 },
              line_numbers: { type: "boolean", default: false },
            },
          },
        },
        effects: { readOnly: true, concurrencySafe: true },
        async execute(args, { cwd, environment, signal }) {
          const { path, offset, limit, start_line, start_column = 1, max_lines, line_numbers = false } = args as {
            path: string; offset?: number; limit?: number; start_line?: number; start_column?: number;
            max_lines?: number; line_numbers?: boolean;
          };
          checkPath(path);
          if ([offset, limit, start_line, start_column, max_lines].some((value) =>
            value !== undefined && (!Number.isSafeInteger(value) || value < 1))
              || typeof line_numbers !== "boolean") {
            throw new Error("read 的行号、列号与行数须为正整数，line_numbers 须为布尔值");
          }
          if (offset !== undefined && start_line !== undefined && offset !== start_line) {
            throw new Error("read 的 offset 和 start_line 冲突");
          }
          if (limit !== undefined && max_lines !== undefined && limit !== max_lines) {
            throw new Error("read 的 limit 和 max_lines 冲突");
          }
          const startLine = offset ?? start_line ?? 1;
          const maxLines = limit ?? max_lines ?? 200;
          signal.throwIfAborted();
          const requested = resolve(cwd, path);
          const override = await resources?.readOverride(requested, signal);
          const target = override ? requested : await environment.resolvePath(path, cwd);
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
              if (line - startLine >= maxLines) {
                laterLines = true;
                return;
              }
              if (line >= startLine) {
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
                  if (line !== startLine || column >= start_column) {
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
          const chunks = override ? [Buffer.from(override.text)] : readChunks(environment, target, signal);
          for await (const bytes of chunks) {
            signal.throwIfAborted();
            if (bytes.includes(0)) throw new Error("read 拒绝包含 NUL 的二进制文件");
            consume(decodeUtf8(decoder, bytes, true));
            if (outputTruncated || laterLines) break;
          }
          if (!outputTruncated && !laterLines) consume(decodeUtf8(decoder));
          signal.throwIfAborted();
          const next = outputTruncated || laterLines ? { next_start_line: line, next_start_column: column } : undefined;
          const range = selected ? `${startLine}-${startLine + selected - 1}` : "空范围";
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
          description: "精确替换 UTF-8 文件中的文本，每处须在原文中唯一匹配且互不重叠，替换前后均最多 1 MiB。",
          parameters: {
            type: "object", required: ["path"], additionalProperties: false,
            properties: {
              path: pathSchema,
              edits: {
                type: "array", minItems: 1, description: "一处或多处替换，各项在同一份原文中匹配。",
                items: {
                  type: "object", required: ["oldText", "newText"], additionalProperties: false,
                  properties: { oldText: oldTextSchema, newText: newTextSchema },
                },
              },
              oldText: oldTextSchema, newText: newTextSchema,
              old_text: oldTextSchema, new_text: newTextSchema,
              old_string: oldTextSchema, new_string: newTextSchema,
            },
          },
        },
        effects: { readOnly: false, concurrencySafe: false },
        async execute(args, { cwd, environment, signal }) {
          const fields = args as Record<string, unknown>;
          const { path, edits } = fields;
          checkPath(path);
          const singles = singleEditFields.filter(([oldKey, newKey]) =>
            fields[oldKey] !== undefined || fields[newKey] !== undefined);
          if (singles.length + Number(edits !== undefined) !== 1) {
            throw new Error("edit 须使用一种参数形式：edits、oldText/newText、old_text/new_text 或 old_string/new_string");
          }
          const [oldKey, newKey] = singles[0] ?? ["oldText", "newText"];
          const inputs = edits === undefined ? [{ oldText: fields[oldKey], newText: fields[newKey] }] : edits;
          if (!Array.isArray(inputs) || !inputs.length) throw new Error("edit 的 edits 须为非空数组");
          const pairs = Array.from(inputs, (input: unknown) => {
            if (input === null || typeof input !== "object" || Array.isArray(input)) {
              throw new Error("edit 的每项替换须为包含 oldText 和 newText 的对象");
            }
            const { oldText, newText, ...extra } = input as Record<string, unknown>;
            if (Object.keys(extra).length) throw new Error("edit 的替换项只允许 oldText 和 newText");
            if (typeof oldText !== "string" || !oldText || typeof newText !== "string") {
              throw new Error(`edit 需要非空 ${oldKey} 与字符串 ${newKey}`);
            }
            if (oldText.includes("\0") || newText.includes("\0")) throw new Error("edit 拒绝包含 NUL 的文本");
            return { oldText, newText };
          });
          signal.throwIfAborted();
          const target = await environment.resolvePath(path, cwd);
          const source = await environment.readBytes(target, fileLimit + 1, signal);
          if (source.length > fileLimit) throw new Error("edit 源文件超过 1 MiB，未修改");
          if (source.includes(0)) throw new Error("edit 拒绝包含 NUL 的二进制文件");
          const text = decodeUtf8(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }), source);
          const crlf = (edits !== undefined || oldKey === "oldText") && text.includes("\r\n") && !/(?<!\r)\n/.test(text);
          const matches = pairs.map((pair, index) => {
            const oldText = crlf ? pair.oldText.replace(/\r?\n/g, "\r\n") : pair.oldText;
            const newText = crlf ? pair.newText.replace(/\r?\n/g, "\r\n") : pair.newText;
            const label = edits === undefined ? oldKey : `edits[${index}].oldText`;
            const start = text.indexOf(oldText);
            if (start < 0) throw new Error(`edit 未找到 ${label}，未修改`);
            if (text.indexOf(oldText, start + 1) >= 0) throw new Error(`edit 找到多处 ${label}，未修改`);
            return { start, end: start + oldText.length, newText };
          }).sort((a, b) => a.start - b.start);
          let end = 0;
          const parts = [];
          for (const match of matches) {
            if (match.start < end) throw new Error("edit 的替换范围重叠，未修改");
            parts.push(text.slice(end, match.start), match.newText);
            end = match.end;
          }
          parts.push(text.slice(end));
          const updated = parts.join("");
          if (Buffer.byteLength(updated) > fileLimit) throw new Error("edit 替换后文件超过 1 MiB，未修改");
          const replacement = Buffer.from(updated);
          signal.throwIfAborted();
          const atomic = environment as ExecutionEnvironment & {
            writeBytesAtomic?(path: string, expected: Buffer, content: Buffer, signal: AbortSignal,
              options?: { replace?: boolean }): Promise<void>;
          };
          if (atomic.writeBytesAtomic) {
            await atomic.writeBytesAtomic(target, source, replacement, signal, { replace: edits !== undefined });
          } else {
            await environment.writeBytes(target, replacement, signal);
          }
          return { content: [{ type: "text", text: `已替换 ${matches.length} 处：${target}（${replacement.length} 字节）` }] };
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
        async execute(args, { cwd, environment, signal }) {
          const { path, content } = args as { path: string; content: string };
          checkPath(path);
          if (typeof content !== "string") throw new Error("write 需要字符串 content");
          if (Buffer.byteLength(content) > fileLimit) throw new Error("write 内容超过 1 MiB，未写入");
          signal.throwIfAborted();
          const target = await environment.resolvePath(path, cwd);
          const data = Buffer.from(content);
          await environment.writeBytes(target, data, signal);
          return { content: [{ type: "text", text: `已写入：${target}（${data.length} 字节）` }] };
        },
      }));
    },
  };
}
