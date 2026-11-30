import type { Plugin } from "@smelter/kernel";
import { CommandsToken, type SlashCommand } from "./contracts.js";

export function commandsPlugin(): Plugin {
  return {
    name: "commands",
    requires: [],
    setup(ctx) {
      const entries = new Map<string, { owner: string; command: SlashCommand }>();
      ctx.provide(CommandsToken, {
        register(owner, command) {
          const name = command.name;
          const previous = entries.get(name);
          if (previous) throw new Error(`插件 ${owner} 重复注册命令 ${name}，已属于 ${previous.owner}`);
          const entry = { owner, command };
          entries.set(name, entry);
          return () => { if (entries.get(name) === entry) entries.delete(name); };
        },
        get(name) { return entries.get(name)?.command; },
        list() { return [...entries.values()].map(({ command }) => command); },
      });
      ctx.defer(() => entries.clear());
    },
  };
}
