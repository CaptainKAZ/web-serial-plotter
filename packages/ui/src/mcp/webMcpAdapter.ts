import type { WebMcpToolDefinition } from './toolRegistry';

interface BrowserModelContext {
  registerTool?: (tool: {
    name: string;
    description: string;
    inputSchema: unknown;
    execute: (args: Record<string, unknown>) => Promise<unknown>;
  }) => (() => void) | void;
  provideContext?: (ctx: { tools: unknown[] }) => void;
  listTools?: () => Array<{ name: string; description: string; inputSchema: unknown }>;
  callTool?: (name: string, args?: Record<string, unknown>) => Promise<unknown>;
}

declare global {
  interface Navigator {
    modelContext?: BrowserModelContext;
  }
  interface Window {
    __ARES_WEBMCP__?: {
      tools: Map<string, WebMcpToolDefinition>;
      listTools: () => Array<{ name: string; description: string; inputSchema: unknown }>;
      callTool: (name: string, args?: Record<string, unknown>) => Promise<unknown>;
    };
  }
}

/**
 * Registers all ARES Plotter tools with the W3C WebMCP `navigator.modelContext` API
 * (and installs a clean spec-compatible `navigator.modelContext` + `window.__ARES_WEBMCP__` interface
 * when running in browsers where the native origin trial flag is not yet enabled).
 */
export function registerBrowserWebMcp(tools: WebMcpToolDefinition[]): () => void {
  if (typeof window === 'undefined') return () => {};

  const toolMap = new Map<string, WebMcpToolDefinition>();
  for (const tool of tools) {
    toolMap.set(tool.name, tool);
  }

  const listTools = () =>
    Array.from(toolMap.values()).map((t) => ({
      name: t.name,
      description: t.description,
      inputSchema: t.inputSchema,
    }));

  const callTool = async (name: string, args: Record<string, unknown> = {}) => {
    const target = toolMap.get(name);
    if (!target) {
      throw new Error(`Unknown WebMCP tool: "${name}"`);
    }
    return target.execute(args);
  };

  window.__ARES_WEBMCP__ = {
    tools: toolMap,
    listTools,
    callTool,
  };

  const cleanupFns: Array<() => void> = [];
  const nativeCtx = navigator.modelContext;

  if (nativeCtx && typeof nativeCtx.registerTool === 'function') {
    for (const tool of tools) {
      try {
        const unregister = nativeCtx.registerTool({
          name: tool.name,
          description: tool.description,
          inputSchema: tool.inputSchema,
          execute: (args) => tool.execute(args || {}),
        });
        if (typeof unregister === 'function') {
          cleanupFns.push(unregister);
        }
      } catch (err) {
        console.warn(`[WebMCP] Failed to register native tool ${tool.name}:`, err);
      }
    }
  } else if (nativeCtx && typeof nativeCtx.provideContext === 'function') {
    try {
      nativeCtx.provideContext({
        tools: tools.map((t) => ({
          name: t.name,
          description: t.description,
          inputSchema: t.inputSchema,
          execute: (args: Record<string, unknown>) => t.execute(args || {}),
        })),
      });
    } catch (err) {
      console.warn('[WebMCP] provideContext failed:', err);
    }
  } else {
    // Polyfill navigator.modelContext so any in-page / extension WebMCP consumer works out-of-the-box
    const polyfillMap = new Map<
      string,
      {
        name: string;
        description: string;
        inputSchema: unknown;
        execute: (args: Record<string, unknown>) => Promise<unknown>;
      }
    >();
    for (const t of tools) {
      polyfillMap.set(t.name, t);
    }

    const polyfill: BrowserModelContext = {
      registerTool(def) {
        polyfillMap.set(def.name, def);
        return () => {
          polyfillMap.delete(def.name);
        };
      },
      provideContext(ctx) {
        if (Array.isArray(ctx.tools)) {
          for (const item of ctx.tools as Array<{
            name: string;
            description: string;
            inputSchema: unknown;
            execute: (args: Record<string, unknown>) => Promise<unknown>;
          }>) {
            polyfillMap.set(item.name, item);
          }
        }
      },
      listTools() {
        return Array.from(polyfillMap.values()).map((t) => ({
          name: t.name,
          description: t.description,
          inputSchema: t.inputSchema,
        }));
      },
      async callTool(name, args = {}) {
        const found = polyfillMap.get(name);
        if (!found) throw new Error(`Unknown WebMCP tool: "${name}"`);
        return found.execute(args);
      },
    };

    try {
      Object.defineProperty(navigator, 'modelContext', {
        value: polyfill,
        configurable: true,
        writable: true,
      });
    } catch {
      // Ignore if navigator is non-extensible in strict sandbox
    }
  }

  return () => {
    for (const fn of cleanupFns) {
      try {
        fn();
      } catch {
        // Ignore
      }
    }
  };
}
