import { HooksToken, ToolsToken, hashPayload } from "@smelter/core";
import type { Plugin } from "@smelter/kernel";

export function approvalPresetPlugin({ mode = "deny" }: { mode?: "deny" | "checkpoint" } = {}): Plugin {
  return {
    name: "preset-approval",
    requires: mode === "deny" ? [ToolsToken] : [ToolsToken, HooksToken],
    setup(ctx) {
      const tools = ctx.get(ToolsToken);
      const canRead = (name: string) => tools.get(name)?.effects?.readOnly === true;

      if (mode === "deny") {
        tools.restrict(tools.definitions().map(({ name }) => name).filter(canRead));
        return;
      }
      const policyHash = hashPayload({ preset: ctx.name, mode, version: 1 });
      ctx.defer(ctx.get(HooksToken).beforeTool(ctx.name, ({ name }) => canRead(name) ? { allow: true } : {
        allow: "suspend", reason: `审查模式要求审批工具 ${name}`, policyHash,
      }));
    },
  };
}
