import { LoopToken, SessionToken, type ApprovalCheckpoint, type CheckpointRecord, type SessionRecord, type LoopService,
  type Observer, type RunResult, type Session } from "@smelter/core";
import { token, type Plugin } from "@smelter/kernel";
import { ChannelsToken } from "./channels.js";

export type ApprovalCommandOptions = Omit<NonNullable<Parameters<LoopService["resumeCheckpoint"]>[3]>, "reason"> & {
  observe?: Observer;
};

export interface ApprovalDecision extends ApprovalCommandOptions {
  checkpointId: string;
  decision: "approved" | "rejected";
  reason?: string;
}

export type ApprovalResolution = { checkpointId: string } & (
  | { status: "not-found" | "in-progress" }
  | { status: "already-decided"; decision: ApprovalDecision["decision"] }
  | { status: "resolved" | "pending"; decision: ApprovalDecision["decision"]; run: RunResult }
);

export type ApprovalCommandResult = ApprovalResolution | { status: "invalid-command" };

export interface ApprovalWorkflowOptions {
  channel?: { name: string; conversationId: string; approverIds: readonly string[] };
}

export interface ApprovalWorkflowService {
  listPending(): ApprovalCheckpoint[];
  handleCommand(text: string, options?: ApprovalCommandOptions): Promise<ApprovalCommandResult | undefined>;
  notifyPending(checkpointId: string, signal?: AbortSignal): Promise<void>;
}

export const ApprovalWorkflowToken = token<ApprovalWorkflowService>("ApprovalWorkflow");
const inProgress = new WeakMap<Session, Set<string>>();
const silent: Observer = { text() {}, notice() {} };
const usage = "用法：/approve <id> 或 /reject <id> [理由]";

export function listPendingApprovals(records: readonly SessionRecord[]): ApprovalCheckpoint[] {
  const pending = new Map<string, ApprovalCheckpoint>();
  for (const record of records) {
    if (record.type !== "checkpoint") continue;
    if (record.action === "suspended") pending.set(record.checkpoint.id, record.checkpoint);
    else pending.delete(record.checkpoint.id);
  }
  return [...pending.values()];
}

export function formatApprovalPrompt(checkpoint: ApprovalCheckpoint): string {
  return [
    `工具 ${checkpoint.toolName} 等待审批（${checkpoint.id}）`,
    `原因：${checkpoint.reason}`,
    `/approve ${checkpoint.id}`,
    `/reject ${checkpoint.id} [理由]`,
  ].join("\n");
}

function lastCheckpoint(session: Session, id: string) {
  return session.records().findLast((record): record is CheckpointRecord =>
    record.type === "checkpoint" && record.checkpoint.id === id);
}

export async function resolveApprovalCommand(loop: LoopService, session: Session,
  { checkpointId, decision, observe = silent, ...meta }: ApprovalDecision,
): Promise<ApprovalResolution> {
  const checkpoint = lastCheckpoint(session, checkpointId);
  if (!checkpoint) return { status: "not-found", checkpointId };
  if (checkpoint.action !== "suspended") {
    return { status: "already-decided", checkpointId, decision: checkpoint.action };
  }
  let active = inProgress.get(session);
  if (!active) inProgress.set(session, active = new Set());
  if (active.has(checkpointId)) return { status: "in-progress", checkpointId };
  active.add(checkpointId);
  try {
    const run = await loop.resumeCheckpoint(checkpointId, decision, observe, meta);
    const status = lastCheckpoint(session, checkpointId)?.action === decision ? "resolved" : "pending";
    return { status, checkpointId, decision, run };
  } finally {
    active.delete(checkpointId);
  }
}

function formatResult(result: ApprovalCommandResult): string {
  switch (result.status) {
    case "invalid-command": return usage;
    case "not-found": return `未找到审批断点 ${result.checkpointId}。`;
    case "in-progress": return `审批 ${result.checkpointId} 正在处理。`;
    case "already-decided": return `审批 ${result.checkpointId} 已有决议。`;
    case "pending": return `审批 ${result.checkpointId} 仍待处理，任务状态为 ${result.run.status}。`;
    case "resolved": return `已${result.decision === "approved" ? "批准" : "拒绝"}审批 ${result.checkpointId}，任务状态为 ${result.run.status}。`;
  }
}

export function approvalWorkflowPlugin({ channel }: ApprovalWorkflowOptions = {}): Plugin {
  return {
    name: "personal-approvals",
    requires: [LoopToken, SessionToken, ...(channel ? [ChannelsToken] : [])],
    setup(ctx) {
      const loop = ctx.get(LoopToken);
      const session = ctx.get(SessionToken);
      const channels = channel && ctx.get(ChannelsToken);
      const adapter = channel && channels?.get(channel.name);
      if (channel && !adapter) throw new Error(`审批通道未注册：${channel.name}`);
      const approvers = new Set(channel?.approverIds);
      const shutdown = new AbortController();
      const active = new Set<Promise<unknown>>();
      function track<T>(signal: AbortSignal | undefined, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
        const cancelled = AbortSignal.any([ctx.signal, shutdown.signal, ...(signal ? [signal] : [])]);
        const task = Promise.resolve().then(() => {
          cancelled.throwIfAborted();
          return work(cancelled);
        }).finally(() => active.delete(task));
        active.add(task);
        return task;
      }

      async function handleCommand(text: string, options: ApprovalCommandOptions) {
        const command = text.trim();
        if (!/^\/(approve|reject)(?:\s|$)/.test(command)) return;
        const match = /^\/(approve|reject)\s+(\S+)(?:\s+([\s\S]+))?$/.exec(command);
        if (!match || (match[1] === "approve" && match[3])) return { status: "invalid-command" } as const;
        return resolveApprovalCommand(loop, session, {
          ...options, checkpointId: match[2], decision: match[1] === "approve" ? "approved" : "rejected", reason: match[3],
        });
      }

      const workflow: ApprovalWorkflowService = {
        listPending: () => listPendingApprovals(session.records()),
        handleCommand: (text, options = {}) => track(options.signal, signal => handleCommand(text, { ...options, signal })),
        notifyPending: (checkpointId, signal) => track(signal, async cancellation => {
          if (!channel || !adapter) throw new Error("未配置审批通知通道");
          const checkpoint = session.pendingCheckpoints().find(item => item.id === checkpointId);
          if (!checkpoint) throw new Error(`未找到待审批的断点：${checkpointId}`);
          await adapter.send({ conversationId: channel.conversationId, text: formatApprovalPrompt(checkpoint), checkpoint }, cancellation);
        }),
      };
      const unsubscribe = channels && channel && adapter && channels.subscribe((message, signal) => {
        if (message.channel !== channel.name || message.conversationId !== channel.conversationId ||
          !approvers.has(message.senderId)) return;
        return track(signal, async cancellation => {
          const result = await handleCommand(message.text, { decidedBy: message.senderId, signal: cancellation });
          if (!result) return;
          const checkpoint = "run" in result ? result.run.checkpoint : undefined;
          await adapter.send({
            conversationId: message.conversationId, replyToId: message.id,
            text: checkpoint ? `${formatResult(result)}\n${formatApprovalPrompt(checkpoint)}` : formatResult(result),
            checkpoint, metadata: { approval: result },
          }, cancellation);
        });
      });
      ctx.defer(async () => {
        unsubscribe?.();
        shutdown.abort(new Error("审批工作流已关闭"));
        await Promise.allSettled(active);
      });
      ctx.provide(ApprovalWorkflowToken, workflow);
    },
  };
}
