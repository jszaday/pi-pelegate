// A fake pi runtime for the composition roots: event handlers, tools (with pi's activate-on-register
// behaviour and `getAllTools` source info), commands, sent messages, and one ExtensionContext per
// session. `emit` snapshots the handler list per event, as pi 1.8.0 does, so a handler registered
// during an event does not see that event.
//
//   const pi = new FakePiHost({ sessionId: "owner" });
//   install(pi, deps);
//   await pi.start();                       // session_start
//   await pi.callTool("delegate_agent", {...});
//   await pi.shutdown();                    // session_shutdown

import type { ExtensionContext, ToolDefinition, ToolInfo } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { PiRootHost } from "../../src/runtime/owner-root.ts";

type Handler = (event: unknown, ctx: ExtensionContext) => unknown;

export interface SentMessage {
  customType: string;
  content: unknown;
  details?: unknown;
  options?: { triggerTurn?: boolean; deliverAs?: string };
}

export interface FakePiOptions {
  sessionId: string;
  sessionFile?: string;
  cwd?: string;
  trusted?: boolean;
  /** Share a session manager with an earlier runtime: pi keeps the session across /reload. */
  sessionManager?: object;
  /** Tools other sources registered before pelegate: name to source. */
  others?: Record<string, string>;
}

export class FakePiHost implements PiRootHost {
  readonly handlers = new Map<string, Handler[]>();
  readonly tools = new Map<string, ToolDefinition<any, any, any>>();
  readonly toolSources = new Map<string, string>();
  readonly registrations: string[] = [];
  active: string[] = ["read", "bash"];
  readonly commands = new Map<string, { handler(args: string, ctx: unknown): Promise<void> }>();
  readonly messages: SentMessage[] = [];
  readonly userMessages: { text: string; deliverAs?: string }[] = [];
  readonly entries: { customType: string; data: unknown }[] = [];
  readonly notifications: { text: string; level: string }[] = [];
  readonly widgets = new Map<string, unknown>();
  /** pi's shared event bus: synchronous, one channel per name. */
  readonly events: PiRootHost["events"] = (() => {
    const channels = new Map<string, Set<(data: unknown) => void>>();
    return {
      emit: (channel: string, data: unknown) => {
        for (const handler of Array.from(channels.get(channel) ?? [])) handler(data);
      },
      on: (channel: string, handler: (data: unknown) => void) => {
        const set = channels.get(channel) ?? new Set();
        channels.set(channel, set);
        set.add(handler);
        return () => set.delete(handler);
      },
    };
  })();
  /** Called after every sendMessage, as a real pi would start a turn on `triggerTurn`. */
  onMessage?: (message: SentMessage) => void;
  idle = true;
  /**
   * An idle waking send starts a run with the message: pi emits agent_start and then message_end
   * after the run is prepared, not inside sendMessage (#157).
   */
  startsIdleRuns = true;
  readonly ctx: ExtensionContext;
  readonly sessionManager: object;

  constructor(options: FakePiOptions) {
    for (const [name, source] of Object.entries(options.others ?? {}))
      this.toolSources.set(name, source);
    const sessionManager = {
      getSessionId: () => options.sessionId,
      getSessionFile: () => options.sessionFile,
      getSessionName: () => undefined,
      getCwd: () => options.cwd ?? "/",
      getEntries: () => [],
      getBranch: () => [],
    };
    this.sessionManager = options.sessionManager ?? sessionManager;
    this.ctx = {
      cwd: options.cwd ?? "/",
      sessionManager: this.sessionManager,
      isProjectTrusted: () => options.trusted ?? false,
      isIdle: () => this.idle,
      abort: () => undefined,
      getContextUsage: () => undefined,
      model: { provider: "test", id: "model" },
      hasUI: true,
      mode: "tui",
      ui: {
        notify: (text: string, level: string) => this.notifications.push({ text, level }),
        setWidget: (key: string, content: unknown) => {
          if (content === undefined) this.widgets.delete(key);
          else this.widgets.set(key, content);
        },
      },
    } as unknown as ExtensionContext;
  }

  readonly on = ((event: string, handler: Handler): (() => void) => {
    const list = this.handlers.get(event) ?? [];
    list.push(handler);
    this.handlers.set(event, list);
    return () => {
      const current = this.handlers.get(event);
      const at = current?.indexOf(handler) ?? -1;
      if (current && at >= 0) current.splice(at, 1);
    };
  }) as PiRootHost["on"];

  /** Handlers currently registered, over all events. */
  handlerCount(): number {
    let n = 0;
    for (const list of this.handlers.values()) n += list.length;
    return n;
  }

  /**
   * Runs every handler of `type`; `ctx` overrides the context pi passes (default `this.ctx`).
   * Resolves to what the last handler that answered returned.
   */
  async emit(
    type: string,
    payload: Record<string, unknown> = {},
    ctx: ExtensionContext = this.ctx,
  ): Promise<unknown> {
    let answer: unknown;
    for (const handler of Array.from(this.handlers.get(type) ?? []))
      answer = (await handler({ type, ...payload }, ctx)) ?? answer;
    return answer;
  }

  async start(reason = "startup"): Promise<void> {
    await this.emit("session_start", { reason });
  }

  async shutdown(reason = "quit"): Promise<void> {
    await this.emit("session_shutdown", { reason });
  }

  registerTool(tool: ToolDefinition<any, any, any>): void {
    this.tools.set(tool.name, tool);
    this.toolSources.set(tool.name, "pelegate");
    this.registrations.push(tool.name);
    if (!this.active.includes(tool.name)) this.active.push(tool.name);
  }

  getActiveTools(): string[] {
    return [...this.active];
  }

  setActiveTools(names: string[]): void {
    this.active = [...names];
  }

  getAllTools(): ToolInfo[] {
    return [...this.toolSources].map(
      ([name, source]) =>
        ({
          name,
          description: name,
          parameters: Type.Object({}),
          exposure: "direct",
          sourceInfo: { path: `/ext/${source}`, source, scope: "user", origin: "top-level" },
        }) as unknown as ToolInfo,
    );
  }

  registerCommand(name: string, options: unknown): void {
    this.commands.set(name, options as { handler(args: string, ctx: unknown): Promise<void> });
  }

  sendMessage(
    message: { customType: string; content: unknown; details?: unknown },
    options?: { triggerTurn?: boolean; deliverAs?: "steer" | "followUp" | "nextTurn" },
  ): void {
    const sent: SentMessage = { ...message, ...(options ? { options } : {}) };
    this.messages.push(sent);
    if (
      this.startsIdleRuns &&
      this.idle &&
      options?.triggerTurn !== false &&
      options?.deliverAs === undefined
    ) {
      // pi keeps `details` on the message it appends, which is how the notifier matches it.
      const appended = { role: "custom", ...message };
      setImmediate(() => {
        for (const type of ["agent_start", "message_end"]) {
          const payload = type === "message_end" ? { message: appended } : {};
          for (const handler of Array.from(this.handlers.get(type) ?? []))
            void handler({ type, ...payload }, this.ctx);
        }
      });
    }
    this.onMessage?.(sent);
  }

  sendUserMessage(content: unknown, options?: { deliverAs?: "steer" | "followUp" }): void {
    this.userMessages.push({
      text: typeof content === "string" ? content : JSON.stringify(content),
      ...(options?.deliverAs ? { deliverAs: options.deliverAs } : {}),
    });
  }

  appendEntry(customType: string, data?: unknown): void {
    this.entries.push({ customType, data });
  }

  /** Runs a registered tool as pi would; returns its text and error flag. */
  async callTool(
    name: string,
    params: unknown,
    signal?: AbortSignal,
  ): Promise<{ text: string; isError: boolean; details: unknown }> {
    const tool = this.tools.get(name);
    if (!tool) throw new Error(`fake pi: no tool "${name}"; registered: ${[...this.tools.keys()]}`);
    const result = await tool.execute("call-1", params, signal, undefined, this.ctx as never);
    const first = result.content[0];
    return {
      text: first && first.type === "text" ? first.text : "",
      isError: result.isError === true,
      details: result.details,
    };
  }

  /** Runs a registered command; returns what it showed. */
  async runCommand(name: string, args = ""): Promise<{ text: string; level: string }> {
    const command = this.commands.get(name);
    if (!command) throw new Error(`fake pi: no command "/${name}"`);
    const before = this.notifications.length;
    await command.handler(args, { ...this.ctx, signal: undefined });
    const shown = this.notifications.slice(before);
    return shown[shown.length - 1] ?? { text: "", level: "none" };
  }

  /** Text of every message whose content is a string, in order. */
  messageTexts(): string[] {
    return this.messages.map((m) => (typeof m.content === "string" ? m.content : ""));
  }
}
