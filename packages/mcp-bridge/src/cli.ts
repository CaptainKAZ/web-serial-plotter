#!/usr/bin/env node
import readline from 'node:readline';
import { AresMcpBridgeServer, type JsonRpcRequest } from './server.ts';

async function main(): Promise<void> {
  const portArgIdx = process.argv.indexOf('--port');
  const port =
    portArgIdx !== -1 && process.argv[portArgIdx + 1]
      ? Number(process.argv[portArgIdx + 1])
      : Number(process.env.ARES_MCP_PORT) || 18923;

  const bridge = new AresMcpBridgeServer();
  const actualPort = await bridge.start(port, '127.0.0.1');

  // Log startup diagnostics to stderr ONLY so stdout remains pure MCP JSON-RPC 2.0!
  process.stderr.write(
    `[ARES WebMCP Bridge] Listening for browser UI on ws://127.0.0.1:${actualPort}/ws (HTTP MCP: http://127.0.0.1:${actualPort}/mcp)\n`
  );

  const rl = readline.createInterface({
    input: process.stdin,
    terminal: false,
  });

  rl.on('line', async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    try {
      const req = JSON.parse(trimmed) as JsonRpcRequest;
      const resp = await bridge.handleJsonRpc(req);
      if (resp) {
        process.stdout.write(JSON.stringify(resp) + '\n');
      }
    } catch (err) {
      process.stdout.write(
        JSON.stringify({
          jsonrpc: '2.0',
          id: null,
          error: { code: -32700, message: `Invalid JSON: ${String(err)}` },
        }) + '\n'
      );
    }
  });

  const shutdown = async () => {
    await bridge.stop();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err) => {
  process.stderr.write(`[ARES WebMCP Bridge Fatal] ${String(err)}\n`);
  process.exit(1);
});
