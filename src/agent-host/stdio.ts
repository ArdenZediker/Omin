import type { AgentHost } from "./host";
import type {
  HostRequest,
  HostResponse,
} from "./protocol";

export type LineWriter = (line: string) => void | Promise<void>;
export type ControlMessageHandler = (message: unknown) => boolean;

/**
 * Newline-delimited JSON Host transport.
 *
 * Input is read line-by-line. Requests are dispatched as soon as a complete
 * line arrives, while output writes are serialized so concurrent commands
 * cannot interleave half a frame.
 */
export class HostStdioServer {
  private writeTail: Promise<void> = Promise.resolve();

  constructor(
    private readonly host: AgentHost,
    private readonly write: LineWriter,
    private readonly controlMessageHandler?: ControlMessageHandler,
  ) {
    this.host.subscribe((message) => {
      void this.send(message);
    });
  }

  async run(input: AsyncIterable<string>): Promise<void> {
    const idleWaits = new Set<Promise<void>>();
    for await (const line of input) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      if (!this.isIdleWait(trimmed)) {
        await this.handleLine(trimmed);
        continue;
      }
      const idleWait = this.handleLine(trimmed);
      idleWaits.add(idleWait);
      void idleWait.then(
        () => idleWaits.delete(idleWait),
        () => idleWaits.delete(idleWait),
      );
    }
    await Promise.all(idleWaits);
    await this.writeTail;
  }

  sendProtocolMessage(message: unknown): Promise<void> {
    return this.send(message);
  }

  private async handleLine(line: string): Promise<void> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      await this.send({
        kind: "response",
        id: "",
        ok: false,
        error: { message: "Host request must be valid JSON", code: "PARSE_ERROR" },
      });
      return;
    }
    try {
      if (this.controlMessageHandler?.(parsed)) return;
    } catch (error: unknown) {
      await this.send({
        kind: "response",
        id: "",
        ok: false,
        error: {
          message: error instanceof Error ? error.message : String(error),
          code: "CONTROL_MESSAGE_ERROR",
        },
      });
      return;
    }

    const request = parsed as HostRequest;
    if (
      request?.kind !== "request"
      || typeof request.id !== "string"
      || typeof request.command !== "string"
    ) {
      await this.send({
        kind: "response",
        id: typeof request?.id === "string" ? request.id : "",
        ok: false,
        error: { message: "Invalid Host request envelope", code: "INVALID_REQUEST" },
      });
      return;
    }
    const response: HostResponse = await this.host.handle(request);
    await this.send(response);
  }

  private isIdleWait(line: string): boolean {
    try {
      const request = JSON.parse(line) as Partial<HostRequest>;
      return request.kind === "request" && request.command === "session.when-idle";
    } catch {
      return false;
    }
  }

  private send(message: unknown): Promise<void> {
    const line = `${JSON.stringify(message)}\n`;
    const write = this.writeTail.then(() => this.write(line));
    this.writeTail = write.catch(() => undefined);
    return write;
  }
}
