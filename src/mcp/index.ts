import { McpBridgeClient } from './bridgeClient';
import { createWebMcpTools, type WebMcpToolDefinition } from './toolRegistry';
import { registerBrowserWebMcp } from './webMcpAdapter';

let activeTools: WebMcpToolDefinition[] | null = null;
let bridgeClientInstance: McpBridgeClient | null = null;
let unregisterNative: (() => void) | null = null;

export function initDualModeWebMcp(): {
  tools: WebMcpToolDefinition[];
  bridgeClient: McpBridgeClient;
  dispose: () => void;
} {
  if (!activeTools) {
    activeTools = createWebMcpTools();
  }
  if (!unregisterNative) {
    unregisterNative = registerBrowserWebMcp(activeTools);
  }
  if (!bridgeClientInstance) {
    bridgeClientInstance = new McpBridgeClient(activeTools);
    bridgeClientInstance.start();
  }

  return {
    tools: activeTools,
    bridgeClient: bridgeClientInstance,
    dispose: () => {
      bridgeClientInstance?.stop();
      bridgeClientInstance = null;
      unregisterNative?.();
      unregisterNative = null;
    },
  };
}

export function getRegisteredWebMcpTools(): WebMcpToolDefinition[] {
  if (!activeTools) {
    activeTools = createWebMcpTools();
  }
  return activeTools;
}
