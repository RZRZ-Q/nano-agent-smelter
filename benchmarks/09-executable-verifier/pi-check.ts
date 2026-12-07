export default function (pi) {
  pi.registerTool({
    name: "verify_cli_startup", label: "CLI 启动核验",
    description: "在一次性候选副本构建并实际启动 CLI 的扩展链，返回命令、退出码和输出。",
    parameters: {type: "object", properties: {}, additionalProperties: false},
    async execute(_id, _params, signal, _onUpdate, ctx) {
      const {code, stdout, stderr} = await pi.exec(process.execPath, ["/opt/hosts/bench/verify-cli.mjs", ctx.cwd], {signal, timeout: 90000});
      const text = "exit=" + code + "\nstdout:\n" + stdout.trimEnd() + "\nstderr:\n" + stderr.trimEnd();
      if (code !== 0) throw new Error(text);
      return {content: [{type: "text", text}], details: {code, stdout, stderr}};
    },
  });
}
