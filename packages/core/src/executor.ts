import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { Plugin } from "@smelter/kernel";
import { ExecutorToken, HooksToken, ToolsToken, type ApprovalCheckpoint, type ToolDenial,
  type ToolDefinition, type ToolResultMessage, type ToolResultOutput } from "./contracts.js";
import { validateToolArguments } from "./tools.js";

export function serialExecutorPlugin(): Plugin {
  return {
    name: "executor-serial",
    requires: [ToolsToken, HooksToken],
    setup(ctx) {
      const tools = ctx.get(ToolsToken);
      const hooks = ctx.get(HooksToken);

      async function commitDenial(denial: ToolDenial, result: ToolResultMessage,
        commit: (result: ToolResultMessage) => Promise<void>, notifyFirst = false) {
        if (notifyFirst) {
          await hooks.notifyDenied(denial);
          await commit(result);
          return;
        }
        try {
          await commit(result);
        } catch (commitError) {
          try {
            await hooks.notifyDenied(denial);
          } catch (denialError) {
            throw new AggregateError([commitError, denialError], "拒绝结果提交失败，拒绝处理也有错误");
          }
          throw commitError;
        }
        await hooks.notifyDenied(denial);
      }

      ctx.provide(ExecutorToken, {
        async rejectTool(call, { cwd, scope, blockedBy, reason, commit }) {
          await commitDenial({ name: call.name, callId: call.id, args: structuredClone(call.arguments),
            cwd, signal: scope.signal, scope, blockedBy, reason }, {
            role: "toolResult", toolCallId: call.id, toolName: call.name,
            content: [{ type: "text", text: `审批拒绝：${reason}` }], isError: true, timestamp: Date.now(),
          }, commit, true);
        },
        async executeBatch(calls, {
          cwd, scope, startIndex = 0, approvedCheckpoint, approvedCheckpoints = [], toolTimeoutMs, notice, commit, onSuspend,
        }) {
          const { signal } = scope;
          if (!Number.isSafeInteger(startIndex) || startIndex < 0 || startIndex > calls.length) {
            throw new RangeError("工具批次起点无效");
          }
          const approvals = approvedCheckpoint ? [approvedCheckpoint, ...approvedCheckpoints] : approvedCheckpoints;
          for (const approval of approvals) {
            const call = calls[startIndex];
            if (!call || approval.runId !== scope.runId || approval.batchIndex !== startIndex ||
                approval.callId !== call.id || approval.toolName !== call.name ||
                !isDeepStrictEqual(approval.args, call.arguments)) {
              throw new Error("审批断点与原工具调用不匹配");
            }
          }
          async function showNotices(items: { owner: string; text: string }[]) {
            for (const item of items) {
              try {
                await notice(item.owner, item.text);
              } catch (error) {
                if (signal.aborted && error === signal.reason) throw error;
                throw new Error(`插件 ${item.owner} 的提示展示失败`, { cause: error });
              }
              signal.throwIfAborted();
            }
          }
          for (let index = startIndex; index < calls.length; index++) {
            signal.throwIfAborted();
            const call = calls[index];
            const args = structuredClone(call.arguments);
            const input = { name: call.name, callId: call.id, args, cwd, signal, scope };
            let tool: ToolDefinition | undefined;
            let output: ToolResultOutput | undefined;
            let denial: ToolDenial | undefined;
            let deniedNotices: { owner: string; text: string }[] = [];
            const failure = (error: unknown): ToolResultOutput => ({
              content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }],
              isError: true,
            });
            try {
              tool = tools.get(call.name);
              if (!tool) throw new Error(`未知工具：${call.name}`);
              validateToolArguments(tool.schema, args);
            } catch (error) {
              output = failure(error);
            }
            if (tool && !output) {
              const decision = await hooks.checkTool(input, index === startIndex ? approvals : undefined);
              signal.throwIfAborted();
              if (decision.decision === "deny") {
                const blockedBy = decision.blockedBy!;
                const reason = decision.reason!;
                denial = { ...input, blockedBy, reason };
                deniedNotices = decision.notices;
                output = {
                  content: [{ type: "text", text: `未执行：插件 ${blockedBy} 拒绝工具 ${call.name}：${reason}` }],
                  isError: true,
                  details: { blockedBy, reason },
                };
              } else {
                await showNotices(decision.notices);
                signal.throwIfAborted();
                if (decision.decision === "suspend") {
                  const checkpoint: ApprovalCheckpoint = {
                    id: randomUUID(), runId: scope.runId, callId: call.id, toolName: call.name,
                    args, batchIndex: index, hookOwner: decision.blockedBy!,
                    policyHash: decision.policyHash!, reason: decision.reason!,
                    createdAt: Date.now(),
                    ...(decision.metadata === undefined ? {} : { metadata: decision.metadata }),
                  };
                  await onSuspend?.(checkpoint);
                  return { status: "suspended", checkpoint };
                }
                const toolSignal = toolTimeoutMs === undefined ? signal
                  : AbortSignal.any([signal, AbortSignal.timeout(toolTimeoutMs)]);
                const toolScope = toolSignal === signal ? scope : { ...scope, signal: toolSignal };
                try {
                  output = await tool.execute(structuredClone(args), { cwd, signal: toolSignal, scope: toolScope, environment: scope.environment });
                  toolSignal.throwIfAborted();
                } catch (error) {
                  if (signal.aborted && error === signal.reason) throw error;
                  output = failure(error);
                }
              }
            }
            if (!output || !Array.isArray(output.content) ||
                (output.isError !== undefined && typeof output.isError !== "boolean")) {
              throw new TypeError(`工具 ${call.name} 返回值必须包含 content 数组及可选 isError 布尔值`);
            }
            const { stopReason } = output;
            if (stopReason !== undefined && (typeof stopReason !== "string" || !stopReason.trim())) {
              throw new TypeError(`工具 ${call.name} 的 stopReason 必须为非空字符串`);
            }
            const result: ToolResultMessage = {
              role: "toolResult", toolCallId: call.id, toolName: call.name, content: output.content,
              isError: output.isError ?? false, timestamp: Date.now(),
              ...(output.details === undefined ? {} : { details: output.details }),
            };
            const snapshot: ToolResultMessage = JSON.parse(JSON.stringify(result, (_key, value) => {
              if (["function", "symbol", "bigint"].includes(typeof value) ||
                  (typeof value === "number" && !Number.isFinite(value))) {
                throw new TypeError(`工具 ${call.name} 返回值不可 JSON 序列化`);
              }
              return value;
            }));
            if (denial) await commitDenial(denial, snapshot, commit);
            else {
              await commit(snapshot);
              await hooks.notifyAfterTool({ ...input, result: snapshot });
            }
            if (stopReason !== undefined) throw new Error(stopReason);
            await showNotices(deniedNotices);
            signal.throwIfAborted();
          }
          return { status: "completed" };
        },
      });
    },
  };
}
