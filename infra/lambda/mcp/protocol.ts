/** Just enough of MCP (JSON-RPC over HTTP, stateless) for tools. */

export const SUPPORTED_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];

export interface ToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations?: Record<string, unknown>;
}

export interface TextContent {
  type: 'text';
  text: string;
}

export interface ImageContent {
  type: 'image';
  /** base64 */
  data: string;
  mimeType: string;
}

/** Text, unless a tool says it also gives images. */
export interface ToolResult<Content = TextContent> {
  content: Content[];
  isError?: boolean;
}

export interface Backend {
  tools: ToolDef[];
  callTool(name: string, args: Record<string, unknown>): Promise<ToolResult<TextContent | ImageContent>>;
}

/** A batch is many tool calls in one request, past the per-request throttle. MCP no longer has batches. */
export const MAX_BATCH = 10;

/** The answers to a request that may hold several messages: one after another, and not too many. */
export async function handleBatch(messages: unknown[], backend: Backend, serverName: string, instructions?: string): Promise<{ replies: unknown[] } | { tooMany: true }> {
  if (messages.length > MAX_BATCH) return { tooMany: true };
  const replies: unknown[] = [];
  for (const m of messages) {
    const reply = await handleMessage(m, backend, serverName, instructions);
    if (reply !== null) replies.push(reply);
  }
  return { replies };
}

interface Message {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

const reply = (id: Message['id'], result: unknown) => ({ jsonrpc: '2.0', id: id ?? null, result });
const fail = (id: Message['id'], code: number, message: string) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message } });

/** One JSON-RPC message in; the response to send back, or null when none is expected (notifications). */
export async function handleMessage(raw: unknown, backend: Backend, serverName: string, instructions?: string): Promise<unknown | null> {
  const msg = raw as Message;
  if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
    return fail(null, -32600, 'Invalid request');
  }
  const isNotification = msg.id === undefined;
  switch (msg.method) {
    case 'initialize': {
      const asked = typeof msg.params?.protocolVersion === 'string' ? msg.params.protocolVersion : '';
      return reply(msg.id, {
        protocolVersion: SUPPORTED_VERSIONS.includes(asked) ? asked : SUPPORTED_VERSIONS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: serverName, version: '1.0.0' },
        ...(instructions ? { instructions } : {}),
      });
    }
    case 'ping':
      return reply(msg.id, {});
    case 'tools/list':
      return reply(msg.id, { tools: backend.tools });
    case 'tools/call': {
      const name = msg.params?.name;
      const args = (msg.params?.arguments ?? {}) as Record<string, unknown>;
      if (typeof name !== 'string' || !backend.tools.some((t) => t.name === name)) return fail(msg.id, -32602, 'Unknown tool');
      if (typeof args !== 'object' || Array.isArray(args)) return fail(msg.id, -32602, 'Arguments must be an object');
      return reply(msg.id, await backend.callTool(name, args));
    }
    default:
      if (isNotification) return null; // e.g. notifications/initialized
      return fail(msg.id, -32601, 'Method not found');
  }
}
