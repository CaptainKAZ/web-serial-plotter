import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { WebSocket, WebSocketServer } from 'ws';

export interface McpToolSchema {
  name: string;
  description: string;
  inputSchema: {
    type: 'object';
    properties: Record<string, unknown>;
    required?: string[];
  };
}

export interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: unknown;
  error?: {
    code: number;
    message: string;
    data?: unknown;
  };
}

const MCP_PROTOCOL_VERSION = '2024-11-05';

const LOAD_ELF_FROM_PATH_TOOL: McpToolSchema = {
  name: 'load_elf_from_path',
  description:
    'Read a local MCU .elf firmware file from disk on the host/WSL filesystem and push it into the connected ARES Plotter browser workbench for DWARF symbol analysis, RTT symbol discovery, and timestamped persistence.',
  inputSchema: {
    type: 'object',
    properties: {
      filePath: {
        type: 'string',
        description: 'Local filesystem path to the compiled .elf file.',
      },
      persist: {
        type: 'boolean',
        description: 'Persist into browser ELF history (default: true).',
      },
    },
    required: ['filePath'],
  },
};

const FALLBACK_CATALOG: McpToolSchema[] = [
  {
    name: 'get_workbench_status',
    description: 'Get complete real-time status of the ARES Plotter browser workbench.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'list_authorized_devices',
    description: 'List browser-authorized WebSerial, ST-Link WebUSB, and CMSIS-DAP probes.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'configure_datasource',
    description: 'Configure data source ("simulated" | "webserial" | "rtt") and transport parameters.',
    inputSchema: { type: 'object', properties: { dataSource: { type: 'string' } } },
  },
  {
    name: 'connect_device',
    description: 'Connect to the configured data source in the browser workbench.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'disconnect_device',
    description: 'Disconnect the active data source.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'set_protocol',
    description: 'Switch active protocol ("default" | "justfloat" | "firewater" | "aresplot" | "custom").',
    inputSchema: {
      type: 'object',
      properties: { protocol: { type: 'string' }, customParserCode: { type: 'string' } },
      required: ['protocol'],
    },
  },
  LOAD_ELF_FROM_PATH_TOOL,
  {
    name: 'search_elf_symbols',
    description: 'Search variables and struct members from the loaded ELF firmware.',
    inputSchema: {
      type: 'object',
      properties: { query: { type: 'string' }, limit: { type: 'number' } },
      required: ['query'],
    },
  },
  {
    name: 'set_monitored_variables',
    description: 'Set AresPlot monitored variables by symbol names.',
    inputSchema: {
      type: 'object',
      properties: { symbolNames: { type: 'array', items: { type: 'string' } } },
      required: ['symbolNames'],
    },
  },
  {
    name: 'write_mcu_variable',
    description: 'Modify an MCU variable live via AresPlot CMD_SET_VARIABLE.',
    inputSchema: {
      type: 'object',
      properties: { symbolName: { type: 'string' }, value: { type: 'number' } },
      required: ['value'],
    },
  },
  {
    name: 'set_mcu_sample_rate',
    description: 'Adjust MCU sampling rate in Hz via AresPlot CMD_SET_SAMPLE_RATE.',
    inputSchema: {
      type: 'object',
      properties: { rateHz: { type: 'number' } },
      required: ['rateHz'],
    },
  },
  {
    name: 'control_capture',
    description: 'Start ("start"), stop ("stop"), or clear ("clear") waveform & terminal capture.',
    inputSchema: {
      type: 'object',
      properties: { action: { type: 'string', enum: ['start', 'stop', 'clear'] } },
      required: ['action'],
    },
  },
  {
    name: 'get_channel_statistics',
    description: 'Compute min/max/mean/std/rms/peakToPeak statistics across channels.',
    inputSchema: { type: 'object', properties: { windowMs: { type: 'number' } } },
  },
  {
    name: 'get_waveform_samples',
    description: 'Fetch peak-preserving downsampled waveform points or trigger CSV download.',
    inputSchema: { type: 'object', properties: { maxPoints: { type: 'number' } } },
  },
  {
    name: 'terminal_io',
    description: 'Read recent terminal lines or transmit ASCII/HEX commands to target hardware.',
    inputSchema: { type: 'object', properties: { sendPayload: { type: 'string' } } },
  },
  {
    name: 'configure_ui_workspace',
    description: 'Configure theme, language, quaternion channel binding, and sub-window visibility.',
    inputSchema: { type: 'object', properties: {} },
  },
];

interface PendingCall {
  resolve: (res: { isError: boolean; payload: unknown }) => void;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * Dual-transport Local MCP Bridge Server:
 * - Hosts WebSocket endpoint `/ws` for the live ARES Plotter browser tab
 * - Exposes standard MCP JSON-RPC 2.0 over BOTH `stdio` AND Streamable HTTP `POST /mcp`!
 */
export class AresMcpBridgeServer {
  private httpServer: http.Server | null = null;
  private wss: WebSocketServer | null = null;
  private activeClient: WebSocket | null = null;
  private advertisedTools: McpToolSchema[] | null = null;
  private callSeq = 0;
  private readonly pendingCalls = new Map<string, PendingCall>();
  private boundPort = 0;

  get port(): number {
    return this.boundPort;
  }

  get hasConnectedBrowser(): boolean {
    return this.activeClient !== null && this.activeClient.readyState === WebSocket.OPEN;
  }

  async start(port = 18923, host = '127.0.0.1'): Promise<number> {
    if (this.httpServer) return this.boundPort;

    const server = http.createServer(async (req, res) => {
      // CORS headers for localhost tooling
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

      if (req.method === 'OPTIONS') {
        res.writeHead(204);
        res.end();
        return;
      }

      if (req.method === 'GET' && req.url === '/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            ok: true,
            browserConnected: this.hasConnectedBrowser,
            toolCount: this.getToolList().length,
          })
        );
        return;
      }

      if (req.method === 'POST' && req.url?.startsWith('/mcp')) {
        const chunks: Buffer[] = [];
        for await (const ch of req) {
          chunks.push(Buffer.isBuffer(ch) ? ch : Buffer.from(ch));
        }
        const rawText = Buffer.concat(chunks).toString('utf-8');
        try {
          const rpcReq = JSON.parse(rawText) as JsonRpcRequest;
          const rpcRes = await this.handleJsonRpc(rpcReq);
          if (!rpcRes) {
            res.writeHead(202);
            res.end();
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(rpcRes));
        } catch (err) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              jsonrpc: '2.0',
              id: null,
              error: { code: -32700, message: `Parse error: ${String(err)}` },
            })
          );
        }
        return;
      }

      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Not Found' }));
    });

    const wss = new WebSocketServer({ server, path: '/ws' });

    wss.on('connection', (ws) => {
      this.activeClient = ws;

      ws.on('message', (data) => {
        try {
          const msg = JSON.parse(data.toString('utf-8')) as Record<string, unknown>;
          if (msg.type === 'register_workbench' && Array.isArray(msg.tools)) {
            this.advertisedTools = msg.tools as McpToolSchema[];
          } else if (msg.type === 'tool_result' && typeof msg.callId === 'string') {
            const waiter = this.pendingCalls.get(msg.callId);
            if (waiter) {
              clearTimeout(waiter.timer);
              this.pendingCalls.delete(msg.callId);
              if (msg.isError) {
                waiter.resolve({ isError: true, payload: msg.error || 'Tool execution error' });
              } else {
                waiter.resolve({ isError: false, payload: msg.result });
              }
            }
          }
        } catch {
          // Ignore malformed WS packets
        }
      });

      ws.on('close', () => {
        if (this.activeClient === ws) {
          this.activeClient = null;
        }
      });
    });

    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => {
        const addr = server.address();
        this.boundPort = typeof addr === 'object' && addr ? addr.port : port;
        resolve();
      });
    });

    this.httpServer = server;
    this.wss = wss;
    return this.boundPort;
  }

  async stop(): Promise<void> {
    for (const [, pending] of this.pendingCalls) {
      clearTimeout(pending.timer);
      pending.resolve({ isError: true, payload: 'Bridge server shutting down.' });
    }
    this.pendingCalls.clear();

    if (this.activeClient) {
      try {
        this.activeClient.close();
      } catch {
        // Ignore
      }
      this.activeClient = null;
    }

    if (this.wss) {
      await new Promise<void>((resolve) => this.wss!.close(() => resolve()));
      this.wss = null;
    }

    if (this.httpServer) {
      await new Promise<void>((resolve) => this.httpServer!.close(() => resolve()));
      this.httpServer = null;
    }
  }

  getToolList(): McpToolSchema[] {
    if (!this.advertisedTools) {
      return FALLBACK_CATALOG;
    }
    const hasLocalElfTool = this.advertisedTools.some((t) => t.name === 'load_elf_from_path');
    return hasLocalElfTool
      ? this.advertisedTools
      : [LOAD_ELF_FROM_PATH_TOOL, ...this.advertisedTools];
  }

  async handleJsonRpc(req: JsonRpcRequest): Promise<JsonRpcResponse | null> {
    // JSON-RPC notifications (no id) require no response
    if (req.id === undefined) {
      return null;
    }

    try {
      switch (req.method) {
        case 'initialize':
          return {
            jsonrpc: '2.0',
            id: req.id,
            result: {
              protocolVersion: MCP_PROTOCOL_VERSION,
              capabilities: {
                tools: { listChanged: true },
              },
              serverInfo: {
                name: 'ares-plotter-webmcp-bridge',
                version: '2.0.0',
              },
            },
          };

        case 'ping':
          return { jsonrpc: '2.0', id: req.id, result: {} };

        case 'tools/list':
          return {
            jsonrpc: '2.0',
            id: req.id,
            result: {
              tools: this.getToolList(),
            },
          };

        case 'tools/call': {
          const toolName = String(req.params?.name || '');
          const toolArgs =
            (req.params?.arguments as Record<string, unknown> | undefined) ?? {};
          const outcome = await this.invokeBrowserTool(toolName, toolArgs);
          return {
            jsonrpc: '2.0',
            id: req.id,
            result: {
              isError: outcome.isError,
              content: [
                {
                  type: 'text',
                  text:
                    typeof outcome.payload === 'string'
                      ? outcome.payload
                      : JSON.stringify(outcome.payload, null, 2),
                },
              ],
            },
          };
        }

        default:
          return {
            jsonrpc: '2.0',
            id: req.id,
            error: {
              code: -32601,
              message: `Method not found: ${req.method}`,
            },
          };
      }
    } catch (err) {
      return {
        jsonrpc: '2.0',
        id: req.id,
        error: {
          code: -32603,
          message: err instanceof Error ? err.message : String(err),
        },
      };
    }
  }

  async invokeBrowserTool(
    name: string,
    args: Record<string, unknown>,
    timeoutMs = 15_000
  ): Promise<{ isError: boolean; payload: unknown }> {
    if (!this.hasConnectedBrowser || !this.activeClient) {
      return {
        isError: true,
        payload:
          'No active ARES Plotter browser tab is connected to the local MCP Bridge. Open the ARES Plotter web UI in Chrome/Edge first so it connects to ws://127.0.0.1:' +
          this.boundPort +
          '/ws.',
      };
    }

    // Bridge-augmented local disk ELF loader -> reads file & forwards as load_elf_base64!
    if (name === 'load_elf_from_path') {
      const filePath = String(args.filePath || '');
      if (!filePath) {
        return { isError: true, payload: 'filePath is required.' };
      }
      try {
        const buf = await fs.readFile(filePath);
        return this.forwardToBrowser(
          'load_elf_base64',
          {
            fileName: path.basename(filePath),
            base64Data: buf.toString('base64'),
            persist: args.persist !== false,
          },
          timeoutMs
        );
      } catch (fsErr) {
        return {
          isError: true,
          payload: `Failed to read local ELF file "${filePath}": ${
            fsErr instanceof Error ? fsErr.message : String(fsErr)
          }`,
        };
      }
    }

    return this.forwardToBrowser(name, args, timeoutMs);
  }

  private forwardToBrowser(
    name: string,
    args: Record<string, unknown>,
    timeoutMs: number
  ): Promise<{ isError: boolean; payload: unknown }> {
    const callId = `call_${++this.callSeq}_${Date.now()}`;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pendingCalls.delete(callId);
        resolve({
          isError: true,
          payload: `Browser WebMCP tool "${name}" timed out after ${timeoutMs} ms.`,
        });
      }, timeoutMs);

      this.pendingCalls.set(callId, { resolve, timer });
      this.activeClient!.send(
        JSON.stringify({
          type: 'call_tool',
          callId,
          name,
          arguments: args,
        })
      );
    });
  }
}
