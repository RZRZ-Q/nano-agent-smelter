import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { link, open, realpath, unlink } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { CommandsToken, decodeSessionLog, newSessionFile, parseSessionLogV4, type SessionHeaderV4 } from "@smelter/core";
import type { Plugin } from "@smelter/kernel";

export interface ForkSessionOptions {
  atCursor?: number;
  branch?: string;
}

async function writeFork(targetPath: string, source: SessionHeaderV4, cursor: number, body: string, branch?: string) {
  if (branch !== undefined && (typeof branch !== "string" || !branch.trim())) {
    throw new Error("分支名必须为非空字符串");
  }
  const header: SessionHeaderV4 = {
    type: "session",
    version: 4,
    sessionId: randomUUID(),
    createdAt: new Date().toISOString(),
    cwd: source.cwd,
    parentSessionId: source.sessionId,
    forkAtCursor: cursor,
    ...(branch === undefined ? {} : { branch }),
  };
  const path = resolve(targetPath);
  const staged = join(dirname(path), `.fork-${header.sessionId}.tmp`);
  const writer = await open(staged, "wx", 0o600);
  try {
    try {
      await writer.writeFile(`${JSON.stringify(header)}\n${body}`);
      await writer.sync();
    } finally {
      await writer.close();
    }
    // 完整的分支一次发布，link 保证目标存在时失败。
    await link(staged, path);
  } finally {
    await unlink(staged);
  }
  return { path, header };
}

export async function forkSession(sourcePath: string, targetPath: string, { atCursor, branch }: ForkSessionOptions = {}) {
  if (atCursor !== undefined && (!Number.isSafeInteger(atCursor) || atCursor < 0)) {
    throw new RangeError("分支游标必须为非负整数");
  }
  const path = await realpath(sourcePath);
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  let contents: string;
  try {
    if (!(await file.stat()).isFile()) throw new Error("源会话必须是普通文件");
    const bytes = await file.readFile();
    // 只读取完整记录，活跃写入可能停在行中甚至 UTF-8 字符中间。
    let end = bytes.lastIndexOf(0x0a) + 1;
    if (atCursor !== undefined) {
      end = 0;
      for (let i = 0; i < Math.max(1, atCursor); i++) {
        const newline = bytes.indexOf(0x0a, end);
        if (newline < 0) throw new RangeError(`分支游标 ${atCursor} 超出源会话的完整记录数 ${i}`);
        end = newline + 1;
      }
    }
    contents = decodeSessionLog(bytes.subarray(0, end), path);
  } finally {
    await file.close();
  }
  const records = parseSessionLogV4(contents, path);
  const source = records[0] as SessionHeaderV4;
  return writeFork(targetPath, source, atCursor ?? records.length, contents.slice(contents.indexOf("\n") + 1), branch);
}

export function sessionBranchPlugin({ sessionsDir }: { sessionsDir?: string } = {}): Plugin {
  return {
    name: "session-branch",
    requires: [CommandsToken],
    setup(ctx) {
      ctx.defer(ctx.get(CommandsToken).register(ctx.name, {
        name: "fork",
        description: "复制当前会话的已提交记录（/fork [分支名] [目标路径]）",
        async run({ args, session, write }) {
          const [, branch, target] = /^(\S+)(?:\s+([\s\S]+))?$/.exec(args.trim()) ?? [];
          const source = session.header;
          const records = session.records();
          const targetPath = target === undefined ? (await newSessionFile(source.cwd, sessionsDir)).path
            : resolve(source.cwd, target);
          const body = records.slice(1).map(record => `${JSON.stringify(record)}\n`).join("");
          const fork = await writeFork(targetPath, source, records.length, body, branch);
          await write(`已创建会话分支：${fork.path}\n`);
        },
      }));
    },
  };
}
