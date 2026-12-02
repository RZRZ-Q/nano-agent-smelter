import { isDeepStrictEqual } from "node:util";
import type { Plugin } from "@smelter/kernel";
import { ToolsToken, type ToolDefinition, type ToolSchema } from "./contracts.js";

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function matchesType(type: unknown, value: unknown): boolean {
  switch (type) {
    case "object": return isObject(value);
    case "array": return Array.isArray(value);
    case "integer": return typeof value === "number" && Number.isInteger(value);
    case "number": return typeof value === "number" && Number.isFinite(value);
    case "null": return value === null;
    case "string":
    case "boolean": return typeof value === type;
    default: return false;
  }
}

function validate(schema: Record<string, unknown>, value: unknown, path: string): void {
  const fail = (rule: string): never => { throw new TypeError(`${path} 不符合 ${rule}`); };
  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.some(type => matchesType(type, value))) fail(`type ${types.join(" | ")}`);
  }
  if (Array.isArray(schema.enum) && !schema.enum.some(item => item === value || isDeepStrictEqual(item, value))) fail("enum");
  if (typeof value === "number") {
    if (typeof schema.minimum === "number" && value < schema.minimum) fail(`minimum ${schema.minimum}`);
    if (typeof schema.maximum === "number" && value > schema.maximum) fail(`maximum ${schema.maximum}`);
  }
  if (typeof value === "string") {
    const length = [...value].length;
    if (typeof schema.minLength === "number" && length < schema.minLength) fail(`minLength ${schema.minLength}`);
    if (typeof schema.maxLength === "number" && length > schema.maxLength) fail(`maxLength ${schema.maxLength}`);
  }
  if (Array.isArray(value)) {
    if (typeof schema.minItems === "number" && value.length < schema.minItems) fail(`minItems ${schema.minItems}`);
    if (typeof schema.maxItems === "number" && value.length > schema.maxItems) fail(`maxItems ${schema.maxItems}`);
    if (schema.uniqueItems === true) {
      for (let i = 0; i < value.length; i++) {
        for (let j = i + 1; j < value.length; j++) {
          if (value[i] === value[j] || isDeepStrictEqual(value[i], value[j])) fail("uniqueItems");
        }
      }
    }
    if (schema.items === false && value.length > 0) fail("items");
    else if (isObject(schema.items)) {
      for (let i = 0; i < value.length; i++) validate(schema.items, value[i], `${path}[${i}]`);
    }
  }
  if (!isObject(value)) return;

  if (Array.isArray(schema.required)) {
    for (const key of schema.required) {
      if (!Object.hasOwn(value, key)) fail(`required ${key}`);
    }
  }
  const properties = isObject(schema.properties) ? schema.properties : {};
  for (const [key, item] of Object.entries(value)) {
    if (Object.hasOwn(properties, key)) {
      const property = properties[key];
      if (isObject(property)) validate(property, item, `${path}.${key}`);
      if (property === false) fail(`properties ${key}`);
    } else if (schema.additionalProperties === false) {
      fail(`additionalProperties ${key}`);
    } else if (isObject(schema.additionalProperties)) {
      validate(schema.additionalProperties, item, `${path}.${key}`);
    }
  }
}

export function validateToolArguments(schema: ToolSchema, args: unknown): void {
  validate(schema.parameters, args, `工具 ${schema.name} 的参数`);
}

export function toolsPlugin(): Plugin {
  return {
    name: "tools",
    requires: [],
    setup(ctx) {
      const entries = new Map<string, { owner: string; tool: ToolDefinition }>();
      let sealed = false;
      let exposed: Set<string> | undefined;
      const visible = (name: string) => exposed === undefined || exposed.has(name);

      ctx.provide(ToolsToken, {
        restrict(names) {
          if (sealed) throw new Error("Tools 已封闭，不能改变工具声明");
          exposed = new Set(names.filter(visible));
        },
        register(owner, definition) {
          const name = definition.schema.name;
          if (sealed) throw new Error(`Tools 已封闭，插件 ${owner} 不能注册 ${name}`);
          const previous = entries.get(name);
          if (previous) throw new Error(`插件 ${owner} 重复注册工具 ${name}，已属于 ${previous.owner}`);
          const tool: ToolDefinition = {
            schema: structuredClone(definition.schema),
            ...(definition.effects !== undefined ? { effects: { ...definition.effects } } : {}),
            ...(definition.resolveHookTarget !== undefined
              ? { resolveHookTarget: definition.resolveHookTarget.bind(definition) } : {}),
            execute: definition.execute.bind(definition),
          };
          entries.set(name, { owner, tool });
          return () => { if (entries.get(name)?.tool === tool) entries.delete(name); };
        },
        get(name) {
          const tool = visible(name) ? entries.get(name)?.tool : undefined;
          if (tool) return { ...tool, schema: structuredClone(tool.schema),
            ...(tool.effects !== undefined ? { effects: { ...tool.effects } } : {}) };
        },
        definitions() {
          return [...entries].filter(([name]) => visible(name)).map(([, { tool }]) => structuredClone(tool.schema));
        },
        seal() { sealed = true; },
      });
      ctx.defer(() => { entries.clear(); sealed = true; });
    },
  };
}
