/**
 * A small Chrome DevTools Protocol client over `--remote-debugging-pipe`.
 *
 * The browser reads commands from file descriptor 3 and writes replies and events to 4, each
 * message a JSON object ending in a NUL byte. A pipe, unlike `--remote-debugging-port`, opens no
 * socket: only the process that started the browser can drive it, and the browser exits when
 * that process goes away.
 */
import { spawn, type ChildProcess } from "node:child_process";
import type { Readable, Writable } from "node:stream";

export interface CdpEvent {
  readonly method: string;
  readonly params: Record<string, any>;
  readonly sessionId?: string;
}

interface Pending {
  readonly resolve: (value: any) => void;
  readonly reject: (error: Error) => void;
  readonly method: string;
}

export class CdpError extends Error {}

export class CdpPipe {
  private nextId = 0;
  private readonly pending = new Map<number, Pending>();
  private readonly listeners = new Set<(event: CdpEvent) => void>();
  private buffer = "";
  private closedWith: Error | undefined;
  readonly child: ChildProcess;
  private readonly input: Writable;

  private constructor(child: ChildProcess, input: Writable, output: Readable) {
    this.child = child;
    this.input = input;
    output.setEncoding("utf8");
    output.on("data", (chunk: string) => this.receive(chunk));
    const fail = (error: Error) => this.shutdown(error);
    output.on("error", fail);
    input.on("error", fail);
    child.on("error", fail);
    child.on("exit", (code) => fail(new CdpError(`The browser exited${code === null ? "" : ` with code ${code}`}.`)));
  }

  /** Starts `exe` with a debugging pipe. `args` must not set any remote debugging switch. */
  static launch(exe: string, args: ReadonlyArray<string>): CdpPipe {
    const child = spawn(exe, [...args, "--remote-debugging-pipe"], {
      stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    const input = child.stdio[3] as Writable | null;
    const output = child.stdio[4] as Readable | null;
    if (!input || !output) {
      child.kill();
      throw new CdpError("Could not open a debugging pipe to the browser.");
    }
    return new CdpPipe(child, input, output);
  }

  get closed(): boolean {
    return this.closedWith !== undefined;
  }

  send<T = any>(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<T> {
    if (this.closedWith) return Promise.reject(this.closedWith);
    const id = ++this.nextId;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve, reject, method });
      this.input.write(`${JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) })}\0`);
    });
  }

  on(listener: (event: CdpEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Asks the browser to quit, and kills it if it has not within a few seconds. */
  async close(): Promise<void> {
    if (this.closedWith) return;
    const exited = new Promise<void>((resolve) => this.child.once("exit", () => resolve()));
    this.send("Browser.close").catch(() => undefined);
    const timer = setTimeout(() => this.child.kill(), 5000);
    await exited;
    clearTimeout(timer);
  }

  private receive(text: string) {
    this.buffer += text;
    let end: number;
    while ((end = this.buffer.indexOf("\0")) !== -1) {
      const raw = this.buffer.slice(0, end);
      this.buffer = this.buffer.slice(end + 1);
      let message: any;
      try {
        message = JSON.parse(raw);
      } catch {
        continue;
      }
      if (typeof message.id === "number") {
        const waiter = this.pending.get(message.id);
        if (!waiter) continue;
        this.pending.delete(message.id);
        if (message.error) waiter.reject(new CdpError(`${waiter.method}: ${message.error.message ?? "failed"}`));
        else waiter.resolve(message.result ?? {});
      } else if (typeof message.method === "string") {
        const event: CdpEvent = { method: message.method, params: message.params ?? {}, sessionId: message.sessionId };
        for (const listener of this.listeners) listener(event);
      }
    }
  }

  private shutdown(error: Error) {
    if (this.closedWith) return;
    this.closedWith = error;
    for (const waiter of this.pending.values()) waiter.reject(error);
    this.pending.clear();
  }
}
