// A fake `freehand web` server for the FreeHand owner launcher's tests: a node http server on
// 127.0.0.1 that speaks only the routes the launcher uses (create session, trust, message,
// interrupt, events) with FreeHand's own request rules: a Bearer token, its own Host, no foreign
// Origin and a JSON content type for POST. Anything else is a 403, as in FreeHand's `allowed()`.

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export interface Posted {
  text: string;
  mode: unknown;
  /** Request headers as the server saw them (lowercased names). */
  headers: IncomingMessage["headers"];
}

export class FakeFreehandWeb {
  readonly token = "tok-fake-secret-0123456789";
  readonly messages: Posted[] = [];
  readonly interrupts: string[] = [];
  readonly trustCalls: { cwd: string; trusted: boolean }[] = [];
  readonly sessionsCreated: string[] = [];
  /** `null` = undecided (creating a session answers 409 needs_trust). */
  trust: boolean | null = true;
  /** Sessions the server knows; a created session is added. */
  known = new Set<string>();
  /** Statuses (or "hang") the next message POSTs answer with, in order. */
  messageScript: (number | "hang")[] = [];
  /** Answers `/api/sessions` with this status instead of creating one. */
  createStatus: number | undefined;
  /** Answers every events request with this status. */
  eventsStatus: number | undefined;
  /** Answers `/api/trust` with this status instead of recording the answer. */
  trustStatus: number | undefined;
  /** Whether the next message answers "queued". */
  busy = false;
  #server: Server | undefined;
  readonly #streams = new Set<ServerResponse>();
  #next = 1;

  get port(): number {
    return (this.#server!.address() as AddressInfo).port;
  }

  get origin(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  /** The line `freehand web --json` prints. */
  get firstLine(): string {
    return JSON.stringify({ url: `${this.origin}/?token=${this.token}`, version: "0.0.0-fake" });
  }

  async start(): Promise<this> {
    this.#server = createServer((req, res) => void this.#handle(req, res));
    await new Promise<void>((resolve) => this.#server!.listen(0, "127.0.0.1", resolve));
    return this;
  }

  async stop(): Promise<void> {
    this.dropStreams();
    this.#server?.closeAllConnections();
    await new Promise<void>((resolve) => this.#server?.close(() => resolve()) ?? resolve());
  }

  /** Ends every open event stream, as a dropped connection would. */
  dropStreams(): void {
    for (const res of this.#streams) res.destroy();
    this.#streams.clear();
  }

  /** Sends an event to every open stream. */
  emit(event: Record<string, unknown>): void {
    for (const res of this.#streams) res.write(`data: ${JSON.stringify(event)}\n\n`);
  }

  get streams(): number {
    return this.#streams.size;
  }

  #allowed(req: IncomingMessage, changing: boolean): boolean {
    if (req.headers.host !== `127.0.0.1:${this.port}`) return false;
    const origin = req.headers.origin;
    if (origin !== undefined && origin !== this.origin) return false;
    if (changing && !(req.headers["content-type"] ?? "").startsWith("application/json"))
      return false;
    return req.headers.authorization === `Bearer ${this.token}`;
  }

  #json(res: ServerResponse, status: number, body: unknown): void {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(body));
  }

  async #handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const changing = req.method === "POST";
    if (!this.#allowed(req, changing))
      return this.#json(res, 403, { error: "forbidden", code: "forbidden" });
    const path = (req.url ?? "").split("?")[0]!;
    const parts = path.split("/").filter((p) => p !== "");
    if (req.method === "GET" && parts.length === 4 && parts[3] === "events") {
      if (this.eventsStatus !== undefined)
        return this.#json(res, this.eventsStatus, { error: "scripted" });
      if (!this.known.has(parts[2]!)) return this.#json(res, 404, { error: "No such session." });
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ type: "hello", state: { busy: false }, seq: 0 })}\n\n`);
      this.#streams.add(res);
      req.on("close", () => this.#streams.delete(res));
      return;
    }
    let raw = "";
    for await (const chunk of req) raw += String(chunk);
    const body = raw === "" ? {} : (JSON.parse(raw) as Record<string, unknown>);
    if (path === "/api/trust") {
      if (this.trustStatus !== undefined)
        return this.#json(res, this.trustStatus, { error: "scripted failure" });
      this.trustCalls.push({ cwd: String(body.cwd), trusted: body.trusted === true });
      this.trust = body.trusted === true;
      return this.#json(res, 200, { ok: true });
    }
    if (path === "/api/sessions") {
      if (this.createStatus !== undefined)
        return this.#json(res, this.createStatus, { error: "scripted failure" });
      if (this.trust === null)
        return this.#json(res, 409, { error: "Do you trust the files?", code: "needs_trust" });
      const id = `sess-${this.#next++}`;
      this.known.add(id);
      this.sessionsCreated.push(id);
      return this.#json(res, 200, { id });
    }
    if (parts.length === 4 && parts[1] === "sessions") {
      if (!this.known.has(parts[2]!)) return this.#json(res, 404, { error: "No such session." });
      if (parts[3] === "interrupt") {
        this.interrupts.push(parts[2]!);
        return this.#json(res, 200, { ok: true });
      }
      if (parts[3] === "message") {
        const next = this.messageScript.shift();
        if (next === "hang") return; // never answers
        if (next !== undefined && next !== 200)
          return this.#json(res, next, { error: "scripted failure" });
        this.messages.push({ text: String(body.text), mode: body.mode, headers: req.headers });
        return this.#json(res, 200, { result: this.busy ? "queued" : "started" });
      }
    }
    return this.#json(res, 404, { error: "Not found." });
  }
}
