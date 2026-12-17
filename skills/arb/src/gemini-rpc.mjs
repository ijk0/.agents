import { isUtf8 } from "node:buffer";
import { isObject } from "./gemini-packet.mjs";

const namespace = "io.modelcontextprotocol/";
const currentVersion = "2026-07-28";
const initializedVersions = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const supportedVersions = [currentVersion, ...initializedVersions];
const maxFrameBytes = 8 * 1024 * 1024;

/**
 * @param {{
 *   name: string,
 *   tools: {name: string, description: string, inputSchema: object, annotations: object}[],
 *   call: (name: string, args: Record<string, unknown>, context: {protocol: string, sampling: boolean, signal: AbortSignal}) => Promise<unknown>
 * }} options
 */
export function serve({ name, tools, call }) {
  const serverInfo = { name, version: "1.0.0" };
  const capabilities = { tools: {} };
  /** @type {Map<string | number, AbortController>} */
  const pending = new Map();
  let sessionProtocol = "";
  let sessionSampling = false;

  /** @param {object} message */
  const write = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
  /** @param {string | number | null} id @param {number} code @param {string} message @param {object} [data] */
  const error = (id, code, message, data) => write({ id, error: { code, message, data } });

  /** @param {string} line */
  async function handle(line) {
    /** @type {unknown} */
    let request;
    try {
      request = JSON.parse(line);
    } catch {
      return error(null, -32700, "Parse error");
    }
    if (!isObject(request) || request.jsonrpc !== "2.0" || typeof request.method !== "string") {
      return error(null, -32600, "Invalid request");
    }
    const { id, method, params = {} } = request;
    if (id === undefined) {
      if (method === "notifications/cancelled" && isObject(params)) {
        const requestId = params.requestId;
        if (typeof requestId === "string" || typeof requestId === "number") {
          const controller = pending.get(requestId);
          pending.delete(requestId);
          controller?.abort();
        }
      }
      return;
    }
    if ((typeof id !== "string" && !(typeof id === "number" && Number.isSafeInteger(id))) || pending.has(id)) {
      return error(null, -32600, "Invalid or duplicate request ID");
    }
    if (!isObject(params)) return error(id, -32602, "Invalid params");
    if (method === "initialize") {
      const requested = params.protocolVersion;
      sessionProtocol = typeof requested === "string" && initializedVersions.includes(requested)
        ? requested
        : initializedVersions[0];
      sessionSampling = isObject(params.capabilities) && isObject(params.capabilities.sampling);
      return write({ id, result: { protocolVersion: sessionProtocol, serverInfo, capabilities } });
    }

    const meta = params._meta ?? {};
    if (!isObject(meta)) return error(id, -32602, "Invalid _meta");
    const version = meta[namespace + "protocolVersion"];
    if (version !== undefined && version !== currentVersion) {
      return error(id, -32022, "Unsupported protocol version", { supported: supportedVersions, requested: version });
    }
    const stateless = version === currentVersion || method === "server/discover";
    const protocol = stateless ? currentVersion : sessionProtocol;
    /** @param {object} payload */
    const reply = (payload) => write({
      id,
      result: stateless
        ? { resultType: "complete", _meta: { [namespace + "serverInfo"]: serverInfo }, ...payload }
        : payload,
    });
    if (method === "server/discover") return reply({ supportedVersions, capabilities });
    if (method === "ping") return reply({});
    if (!protocol) return error(id, -32002, "Initialize first or supply protocol metadata");
    if (method === "tools/list") return reply({ tools });
    if (method !== "tools/call") return error(id, -32601, "Method not found");
    const { name: toolName, arguments: args = {} } = params;
    if (typeof toolName !== "string" || !tools.some((tool) => tool.name === toolName) || !isObject(args)) {
      return error(id, -32602, "Unknown tool or invalid arguments");
    }
    if (pending.size >= 16) return error(id, -32000, "Too many pending calls");

    const controller = new AbortController();
    pending.set(id, controller);
    try {
      const clientCapabilities = meta[namespace + "clientCapabilities"];
      const sampling = stateless
        ? isObject(clientCapabilities) && isObject(clientCapabilities.sampling)
        : sessionSampling;
      const value = await call(toolName, args, { protocol, sampling, signal: controller.signal });
      if (!controller.signal.aborted) {
        reply({ content: [{ type: "text", text: JSON.stringify(value ?? null) }], isError: false });
      }
    } catch (err) {
      if (!controller.signal.aborted) {
        const message = err instanceof Error ? err.message : String(err);
        reply({ content: [{ type: "text", text: JSON.stringify({ error: message.slice(0, 1500) }) }], isError: true });
      }
    } finally {
      if (pending.get(id) === controller) pending.delete(id);
    }
  }

  /** @type {Buffer[]} */
  let parts = [];
  let size = 0;
  function finishFrame() {
    const line = size <= maxFrameBytes ? Buffer.concat(parts, size) : null;
    parts = [];
    size = 0;
    if (!line || !isUtf8(line)) {
      error(null, -32700, "Invalid UTF-8 or oversized JSON-RPC frame");
      return;
    }
    const json = line.toString("utf8");
    if (json.trim()) void handle(json).catch(() => error(null, -32603, "Internal error"));
  }
  process.stdin.on("data", (/** @type {Buffer} */ chunk) => {
    for (let start = 0; start < chunk.length;) {
      const newline = chunk.indexOf(10, start);
      const end = newline === -1 ? chunk.length : newline;
      size += end - start;
      if (size <= maxFrameBytes) parts.push(chunk.subarray(start, end));
      else parts = [];
      if (newline !== -1) finishFrame();
      start = end + 1;
    }
  });
  process.stdin.on("end", () => {
    for (const controller of pending.values()) controller.abort();
  });
}
