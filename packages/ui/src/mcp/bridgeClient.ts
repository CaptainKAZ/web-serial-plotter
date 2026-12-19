import { useAppStore } from '../store/useAppStore';
import type { WebMcpToolDefinition } from './toolRegistry';

export const DEFAULT_MCP_BRIDGE_PORT = 18923;

interface BridgeCallRequest {
  type: 'call_tool';
  callId: string;
  name: string;
  arguments?: Record<string, unknown>;
}

function resolveBridgeWsUrl(): string {
  if (typeof window === 'undefined') {
    return `ws://127.0.0.1:${DEFAULT_MCP_BRIDGE_PORT}/ws`;
  }
  const params = new URLSearchParams(window.location.search);
  const customUrl = params.get('mcpBridge');
  if (customUrl) return customUrl;
  const port = Number(params.get('mcpPort')) || DEFAULT_MCP_BRIDGE_PORT;
  return `ws://127.0.0.1:${port}/ws`;
}

/**
 * Persistent WebSocket client connecting the browser workbench to the local Node.js MCP Bridge
 * so desktop/CLI coding agents (Claude Code, Antigravity, Cursor, OpenCode) can operate the live UI!
 */
export class McpBridgeClient {
  private ws: WebSocket | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;
  private backoffMs = 1500;
  private readonly toolMap = new Map<string, WebMcpToolDefinition>();
  readonly wsUrl: string;

  constructor(tools: WebMcpToolDefinition[], wsUrl?: string) {
    for (const t of tools) {
      this.toolMap.set(t.name, t);
    }
    this.wsUrl = wsUrl ?? resolveBridgeWsUrl();
  }

  start(): void {
    if (typeof WebSocket === 'undefined') return;
    this.stopped = false;
    this.connectAttempt();
  }

  stop(): void {
    this.stopped = true;
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // Ignore
      }
      this.ws = null;
    }
    useAppStore.getState().setRuntimePatch({ mcpBridgeConnected: false });
  }

  private connectAttempt(): void {
    if (this.stopped) return;

    let socket: WebSocket;
    try {
      socket = new WebSocket(this.wsUrl);
    } catch {
      this.scheduleReconnect();
      return;
    }

    this.ws = socket;

    socket.onopen = () => {
      this.backoffMs = 1500;
      useAppStore.getState().setRuntimePatch({ mcpBridgeConnected: true });

      // Advertise tool catalog to the local MCP Bridge Server
      const catalog = Array.from(this.toolMap.values()).map((t) => ({
        name: t.name,
        description: t.description,
        inputSchema: t.inputSchema,
      }));
      socket.send(
        JSON.stringify({
          type: 'register_workbench',
          app: 'ares-web-serial-plotter',
          version: '2.0.0',
          tools: catalog,
        })
      );
    };

    socket.onmessage = async (ev) => {
      try {
        const msg = JSON.parse(String(ev.data)) as BridgeCallRequest;
        if (msg.type !== 'call_tool' || !msg.callId) return;

        const tool = this.toolMap.get(msg.name);
        if (!tool) {
          socket.send(
            JSON.stringify({
              type: 'tool_result',
              callId: msg.callId,
              isError: true,
              error: `Unknown tool "${msg.name}"`,
            })
          );
          return;
        }

        try {
          const result = await tool.execute(msg.arguments || {});
          socket.send(
            JSON.stringify({
              type: 'tool_result',
              callId: msg.callId,
              isError: false,
              result,
            })
          );
        } catch (execErr) {
          const errMsg = execErr instanceof Error ? execErr.message : String(execErr);
          socket.send(
            JSON.stringify({
              type: 'tool_result',
              callId: msg.callId,
              isError: true,
              error: errMsg,
            })
          );
        }
      } catch {
        // Ignore malformed messages
      }
    };

    socket.onclose = () => {
      if (this.ws === socket) {
        this.ws = null;
      }
      useAppStore.getState().setRuntimePatch({ mcpBridgeConnected: false });
      this.scheduleReconnect();
    };

    socket.onerror = () => {
      // Quietly close; onclose will handle backoff retry
      try {
        socket.close();
      } catch {
        // Ignore
      }
    };
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer !== null) return;
    const delay = this.backoffMs;
    this.backoffMs = Math.min(12_000, Math.round(this.backoffMs * 1.5));
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connectAttempt();
    }, delay);
  }
}
