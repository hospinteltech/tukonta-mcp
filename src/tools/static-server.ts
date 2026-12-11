import { randomBytes } from "node:crypto";
import {
  CLIENT_CAPABILITIES_META_KEY, CLIENT_INFO_META_KEY, createRequestStateCodec, McpServer,
  type ClientCapabilities, type ElicitResult, type Implementation, type Request, type RequestId, type RequestOptions,
  type ServerContext, type StandardSchemaWithJSON, type Tool, type ToolCallback,
} from "@modelcontextprotocol/server";
import type { z } from "zod";
import { toolInputSchema } from "./input-schema.js";

type ClientEnvelope = {
  [CLIENT_CAPABILITIES_META_KEY]?: ClientCapabilities;
  [CLIENT_INFO_META_KEY]?: Implementation;
};

export type Continuation =
  | { operation: "write"; id: string; deadline: number }
  | { operation: "resolve"; id: string; deadline: number; decision: string }
  | { operation: "add" | "update" | "remove"; id: string };

export class StaticToolServer extends McpServer {
  readonly #legacyInputs = new Map<RequestId, { deadline: number; timer: NodeJS.Timeout; onError?: () => void }>();
  readonly continuation;

  constructor(info: Implementation, instructions?: string) {
    const continuation = createRequestStateCodec<Continuation>({ key: randomBytes(32) });
    super(info, { instructions, capabilities: { tools: {} }, requestState: { verify: continuation.verify } });
    this.continuation = continuation;

    this.#installLegacyInputAdapter();
  }

  #installLegacyInputAdapter(): void {
    // The SDK's legacy shim owns the send options. A failed delivery is
    // presented as a cancellation to the shim so URL callers can return a link.
    const send = this.server.request.bind(this.server);
    const elicit: (request: { method: "elicitation/create"; params?: Record<string, unknown> },
      options: RequestOptions) => Promise<ElicitResult> = send;
    type Args = [options?: RequestOptions] | [resultSchema: Parameters<typeof send>[1], options?: RequestOptions];
    this.server.request = ((request: Request, ...args: Args) => {
      const [options] = args;
      if (request.method === "elicitation/create" && args.length === 1 && options && "relatedRequestId" in options) {
        const id = options.relatedRequestId;
        const input = id === undefined ? undefined : this.#legacyInputs.get(id);
        if (id !== undefined && input) {
          this.#legacyInputs.delete(id);
          clearTimeout(input.timer);
          return elicit({ method: "elicitation/create", params: request.params }, {
            ...options, timeout: Math.max(1, input.deadline - Date.now()), resetTimeoutOnProgress: false,
          }).catch((): ElicitResult => {
            if (!options.signal?.aborted) input.onError?.();
            return { action: "cancel" };
          });
        }
      }
      // Preserve both overloads, including custom result schemas.
      return Reflect.apply(send, this.server, [request, ...args]) as Promise<unknown>;
    }) as typeof this.server.request;
  }

  limitLegacyInput({ mcpReq }: ServerContext, deadline: number, onError?: () => void): void {
    if (this.modern) return;
    const { id } = mcpReq;
    const timer = setTimeout(() => {
      if (this.#legacyInputs.get(id)?.timer === timer) this.#legacyInputs.delete(id);
    }, Math.max(1, deadline - Date.now())).unref();
    this.#legacyInputs.set(id, { deadline, timer, onError });
  }

  get modern(): boolean {
    return this.server.getNegotiatedProtocolVersion() === "2026-07-28";
  }

  clientCapabilities({ mcpReq }: ServerContext) {
    return this.modern ? (mcpReq.envelope as ClientEnvelope | undefined)?.[CLIENT_CAPABILITIES_META_KEY]
      : this.server.getClientCapabilities();
  }

  clientInfo({ mcpReq }: ServerContext) {
    return this.modern ? (mcpReq.envelope as ClientEnvelope | undefined)?.[CLIENT_INFO_META_KEY]
      : this.server.getClientVersion();
  }

  addTool<Input, Output>(
    name: string,
    config: Required<Pick<Tool, "title" | "description" | "annotations">> & { inputSchema: z.ZodType<Output, Input>; outputSchema?: z.ZodObject },
    callback: ToolCallback<StandardSchemaWithJSON<Input, Output>>,
  ): void {
    const standard = config.inputSchema["~standard"];
    const inputSchema: StandardSchemaWithJSON<Input, Output> = {
      "~standard": {
        ...standard,
        jsonSchema: { ...standard.jsonSchema, input: () => toolInputSchema(config.inputSchema) },
      },
    };
    this.registerTool(name, { ...config, inputSchema }, callback);
    if (this.server.getCapabilities().tools?.listChanged) {
      // The tool list stays fixed for the connection.
      this.server.registerCapabilities({ tools: { listChanged: undefined } });
    }
  }
}
