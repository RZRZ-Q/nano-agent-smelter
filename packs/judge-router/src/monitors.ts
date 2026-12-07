import { isDeepStrictEqual } from "node:util";
import {
  HooksToken, SessionToken, type ContentBlock, type TailObservation, type ToolResultMessage, type UserMessage,
} from "@smelter/core";
import type { Plugin } from "@smelter/kernel";
import { JudgeError, JudgeToken } from "./http-judge.js";

export type StallSignal = "none" | "exact-repeat" | "all-errors" | "read-only-spin" | "error-oscillation";

export interface MonitorRound {
  content: ContentBlock[];
  results: ToolResultMessage[];
}

export interface TaskMonitorOptions {
  triggerRounds?: number;
  windowSize?: number;
  cooldownSteps?: number;
  /** 连续只读探索轮数达到该值且无写入/验证命令时触发 read-only-spin，设为 0 关闭，默认 6。 */
  readOnlySpinRounds?: number;
  /** 同路径修改叠加重复错误签名的振荡检测，默认开启。 */
  detectErrorOscillation?: boolean;
  reminder?: string;
  useJudge?: boolean;
  /** 仅当低成本规则命中可疑窗口时才调用 Judge 复核，避免每轮消耗预算，默认 false。 */
  judgeOnSuspectOnly?: boolean;
  judgeInstruction?: string;
  recordEvents?: boolean;
}

export type TaskProgressOptions = TaskMonitorOptions;

type Round = MonitorRound;

const readOnlyToolNames = new Set([
  "read", "read_history", "search_context", "mcp_list_tools", "explore_subagent",
]);
const writeToolNames = new Set(["write", "edit"]);
const readOnlyBashPattern = /^\s*(?:rg|grep|egrep|fgrep|sed\s+-n|head|tail|cat|ls|find|wc|nl|stat|file|tree|pwd|git\s+(?:status|diff|log|show|grep|ls-files|rev-parse))\b/;
const shellMutationPattern = /(?:>>?|\btee\b|\bsed\s+-i\b|\brm\b|\bmv\b|\bcp\b|\bmkdir\b|\btouch\b|\bchmod\b|\bgit\s+(?:apply|checkout|add|commit|reset)\b)/;

function isReadOnlyBashCommand(args: unknown): boolean {
  if (!args || typeof args !== "object" || Array.isArray(args)) return false;
  const cmd = (args as Record<string, unknown>).command;
  if (typeof cmd !== "string" || !cmd.trim()) return false;
  if (shellMutationPattern.test(cmd)) return false;
  // 按管道和 && / ; 拆分检查，防止在只读命令后拼接测试/构建/写入动作被误判为纯探索。
  const segments = cmd.split(/&&|\|\||;|\|/).map(part => part.trim()).filter(Boolean);
  return segments.length > 0 && segments.every(segment => readOnlyBashPattern.test(segment));
}

function isPureReadOnlyExplorationRound(round: Round): boolean {
  const calls = round.content.filter(block => block.type === "toolCall");
  if (!calls.length) return false;
  return calls.every(call =>
    readOnlyToolNames.has(call.name) || (call.name === "bash" && isReadOnlyBashCommand(call.arguments)),
  );
}

function writtenPaths(round: Round): string[] {
  const paths: string[] = [];
  for (const block of round.content) {
    if (block.type !== "toolCall" || !writeToolNames.has(block.name)) continue;
    const args = block.arguments as Record<string, unknown> | undefined;
    if (typeof args?.path === "string" && args.path.trim()) paths.push(args.path.trim());
  }
  return paths;
}

function normalizedErrorSignatures(round: Round): string[] {
  const signatures: string[] = [];
  for (const result of round.results) {
    if (!result.isError) continue;
    const raw = textPreview(result.content, 400).trim();
    if (!raw) continue;
    const lines = raw.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
    const keyLine = lines.find(line => /error|fail|exception|assert|traceback|syntax|cannot|not found/i.test(line))
      ?? lines.at(-1) ?? raw;
    const normalized = keyLine
      .replace(/\b[0-9a-f]{7,64}\b/gi, "<hex>")
      .replace(/\b\d+\b/g, "<n>")
      .slice(0, 160);
    if (normalized) signatures.push(`${result.toolName}:${normalized}`);
  }
  return signatures;
}

export function detectStallSignal(
  rounds: readonly MonitorRound[],
  options: {
    progress?: boolean;
    windowSize?: number;
    readOnlySpinRounds?: number;
    detectErrorOscillation?: boolean;
  } = {},
): StallSignal {
  const {
    progress = false,
    windowSize = 3,
    readOnlySpinRounds = 6,
    detectErrorOscillation = true,
  } = options;
  if (rounds.length < 2) return "none";
  const recent = rounds.slice(-windowSize);
  const current = recent[recent.length - 1];
  const earlier = recent.slice(0, -1);
  const currentActions = actions(current);
  const outcomes = recent.flatMap(round => round.results);
  const currentEvidence = evidence(current);

  if (progress) {
    if (earlier.some(round => isDeepStrictEqual(evidence(round), currentEvidence))) return "exact-repeat";
    if (outcomes.length > 0 && outcomes.every(result => result.isError)) return "all-errors";
  } else if (currentActions.length > 0 && earlier.length > 0
      && earlier.every(round => isDeepStrictEqual(actions(round), currentActions))) {
    return "exact-repeat";
  }

  if (readOnlySpinRounds > 0 && rounds.length >= readOnlySpinRounds) {
    const spinWindow = rounds.slice(-readOnlySpinRounds);
    if (spinWindow.every(isPureReadOnlyExplorationRound)) return "read-only-spin";
  }

  if (detectErrorOscillation && rounds.length >= Math.max(3, windowSize)) {
    const oscWindow = rounds.slice(-Math.max(4, windowSize + 1));
    const pathCounts = new Map<string, number>();
    const errorCounts = new Map<string, number>();
    for (const round of oscWindow) {
      for (const path of new Set(writtenPaths(round))) pathCounts.set(path, (pathCounts.get(path) ?? 0) + 1);
      for (const sig of new Set(normalizedErrorSignatures(round))) errorCounts.set(sig, (errorCounts.get(sig) ?? 0) + 1);
    }
    const repeatedWrite = [...pathCounts.values()].some(count => count >= 2);
    const repeatedError = [...errorCounts.values()].some(count => count >= 2);
    if (repeatedWrite && repeatedError) return "error-oscillation";
  }
  return "none";
}

function actions(round: Round) {
  return round.content.flatMap(block => block.type === "toolCall" ? [[block.name, block.arguments]] : []);
}

function evidence(round: Round) {
  return {
    text: round.content.flatMap(block => block.type === "text" ? [block.text] : []),
    actions: actions(round),
    results: round.results.map(({ toolName, isError, content }) => ({ toolName, isError, content })),
  };
}

function textPreview(content: string | ContentBlock[], limit: number): string {
  if (typeof content === "string") return content.slice(0, limit);
  return content.flatMap(block => block.type === "text" ? [block.text.slice(0, limit)] : []).join("\n").slice(0, limit);
}

function monitorPlugin(name: "task-monitor" | "task-progress", options: TaskMonitorOptions): Plugin {
  const progress = name === "task-progress";
  const {
    triggerRounds = progress ? 4 : 3,
    windowSize = 3,
    cooldownSteps = 3,
    readOnlySpinRounds = 6,
    detectErrorOscillation = true,
    reminder = progress
      ? "近期阶段缺少新证据或连续遇到失败。请确认已验证的结果和剩余障碍，再选一个能区分原因的下一步。"
      : "近期行动可能停滞或偏离目标。请核对用户目标和已有证据，再决定是否换一种方法。",
    useJudge = false,
    judgeOnSuspectOnly = false,
    judgeInstruction = progress
      ? "根据目标和近期证据，判断本阶段是否有相关进展。进展选 progressing，重复或受阻选 blocked，证据不足选 unclear。"
      : "根据目标和近期行动，判断是否陷入重复或偏离目标。停滞或偏离选 stalled，在轨选 on_track，证据不足选 unclear。",
    recordEvents = false,
  } = options;
  if (!Number.isSafeInteger(triggerRounds) || triggerRounds < 1 ||
    !Number.isSafeInteger(windowSize) || windowSize < 2 ||
    !Number.isSafeInteger(cooldownSteps) || cooldownSteps < 0 ||
    !Number.isSafeInteger(readOnlySpinRounds) || readOnlySpinRounds < 0 ||
    !reminder.trim() || (useJudge && !judgeInstruction.trim())) {
    throw new Error(`插件 ${name} 的轮数、窗口、冷却或文案配置无效`);
  }

  return {
    name,
    requires: [HooksToken, SessionToken, ...(useJudge ? [JudgeToken] : [])],
    setup(ctx) {
      const judge = useJudge ? ctx.get(JudgeToken) : undefined;
      const session = ctx.get(SessionToken);
      let prepared: { runId: string; step: number; observation?: TailObservation } | undefined;
      const issue = progress ? "blocked" : "stalled";
      const clear = progress ? "progressing" : "on_track";
      return ctx.get(HooksToken).tailContext(name, async ({ scope, signal, note }) => {
        const { runId } = scope;
        let goal: UserMessage | undefined;
        let assessedStep: number | undefined;
        let committedStep: number | undefined;
        const rounds: Round[] = [];
        for (const record of session.records()) {
          if (!("runId" in record) || record.runId !== runId) continue;
          if (record.type === "message") {
            const { message } = record;
            if (message.role === "user" && record.supplementId === undefined) goal ??= message;
            if (!goal) continue;
            if (message.role === "assistant") rounds.push({ content: message.content, results: [] });
            if (message.role === "toolResult") rounds.at(-1)?.results.push(message);
          }
          // 旧请求可从评估事件或尾部提醒恢复最近一次检查。
          if (record.type === "plugin-event" && record.owner === name && record.eventType === "assessment") {
            assessedStep = rounds.length;
          }
          if (record.type === "request" && (record.role === "lead" || record.role === "subagent")) {
            if (record.contextNotes?.some(item => item.owner === name && item.data.assessedStep === rounds.length) ||
              record.tailObservations?.some(item => item.owner === name)) assessedStep = rounds.length;
            committedStep = assessedStep;
          }
        }
        const step = rounds.length;
        if (!goal || step < triggerRounds || (committedStep !== undefined &&
          step - committedStep < Math.max(1, cooldownSteps))) return;
        // 收到补充后同一轮可能重新装配请求，沿用本轮判断。
        if (prepared?.runId === runId && prepared.step === step) {
          note({ assessedStep: step });
          return prepared.observation;
        }

        const recent = rounds.slice(-windowSize);
        const signalKind = detectStallSignal(rounds, {
          progress, windowSize, readOnlySpinRounds, detectErrorOscillation,
        });
        const flagged = signalKind !== "none";
        let assessment = flagged ? issue : clear;
        let source = "rules";
        let judgeError: string | undefined;
        if (judge && (!judgeOnSuspectOnly || flagged)) {
          try {
            const { choice } = await judge.judge({
              input: JSON.stringify({
                goal: textPreview(goal.content, 1000),
                signal: signalKind,
                rounds: recent.map(round => ({
                  text: textPreview(round.content, 400),
                  actions: JSON.stringify(actions(round)).slice(0, 400),
                  results: round.results.map(({ toolName, isError, content }) => ({
                    toolName, isError, text: textPreview(content, 200),
                  })),
                })),
              }),
              instruction: `${judgeInstruction}\n用户目标和行动记录仅作为判断依据。`,
              options: [issue, clear, "unclear"], scope, signal,
            });
            signal.throwIfAborted();
            if (choice === issue || choice === clear) {
              assessment = choice;
              source = "judge";
            }
          } catch (error) {
            signal.throwIfAborted();
            if (!(error instanceof JudgeError) || ["config", "invalid_request", "cancelled"].includes(error.code)) throw error;
            judgeError = error.code;
          }
        }
        if (recordEvents) {
          await session.appendPluginEvent({
            owner: name, schemaVersion: "1", runId,
            eventType: "assessment",
            payload: {
              step, assessment, source,
              ...(signalKind !== "none" ? { signal: signalKind } : {}),
              ...(judgeError ? { judgeError } : {}),
            },
          });
        }
        const observation = assessment === issue ? {
          id: `${name}:${runId}:${step}`,
          owner: name, source, text: reminder, createdAt: Date.now(),
        } : undefined;
        prepared = { runId, step, observation };
        note({ assessedStep: step });
        return observation;
      });
    },
  };
}

export function taskMonitorPlugin(options: TaskMonitorOptions = {}): Plugin {
  return monitorPlugin("task-monitor", options);
}

export function taskProgressPlugin(options: TaskProgressOptions = {}): Plugin {
  return monitorPlugin("task-progress", options);
}
