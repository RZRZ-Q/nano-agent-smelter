declare module "*lib/mu/index.js" {
  type Runtime = import("./browser.js").BrowserRuntime;
  type Provider = import("./browser.js").BrowserJudgeProvider;
  type LlmComplete = Parameters<import("./browser.js").BrowserJudgeService["create"]>[0];

  export const runBrowserTask: Runtime["runBrowserTask"];
  export const launchChrome: Runtime["launchChrome"];
  export const BrowserSession: Runtime["BrowserSession"];
  export const CdpConnection: Runtime["CdpConnection"];
  export const TEXT_RULES: string;

  export class Bounds {
    constructor(start: string, resolve?: (host: string) => Promise<readonly string[]>);
    refuse(url: string): Promise<{ readonly where: string; readonly what: string } | undefined>;
  }

  export class Judge {
    constructor(options: { provider: Provider; timeoutMs?: number });
  }

  export class DecisionEngine {
    constructor(options: { judge: Judge; defaultMode?: "off" | "shadow" | "active" });
  }

  export class LlmJudgeProvider implements Provider {
    constructor(options: { id: string; complete: LlmComplete });
    readonly id: string;
    evaluate: Provider["evaluate"];
  }

  export class TypeSafeJudgeProvider implements Provider {
    constructor(options: { apiKey: string | (() => string); keyName?: string; keyOptional?: boolean;
      model?: string; baseUrl?: string; fetch?: typeof fetch });
    readonly id: string;
    evaluate: Provider["evaluate"];
  }
}
