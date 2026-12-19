import * as vscode from 'vscode';
import type {
  BackpressureStats,
  HostToWebviewMessage,
  LoadElfResult,
  PlotterTheme,
  WebviewToHostMessage,
} from './api';
import {
  decodeBase64,
  encodeBase64,
  FLUSH_INTERVAL_MS,
  MAX_IN_FLIGHT_BATCHES,
  RING_BUFFER_CAPACITY,
  StreamCoalescer,
} from './backpressure';

export const VIEW_TYPE = 'serialPlotter.workbench';
export const DEFAULT_RPC_TIMEOUT_MS = 15_000;

interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * Generates the strict CSP policy required for ARES Plotter Webview.
 * Note: intentionally forbids `'unsafe-eval'`; allows `'wasm-unsafe-eval'` for ELF WASM analyzer.
 */
export function buildWebviewCsp(cspSource: string): string {
  return [
    "default-src 'none'",
    `script-src ${cspSource} 'wasm-unsafe-eval'`,
    `style-src ${cspSource} 'unsafe-inline'`,
    `img-src ${cspSource} data: blob:`,
    `worker-src ${cspSource} blob:`,
    `connect-src ${cspSource} ws://127.0.0.1:* http://127.0.0.1:*`,
  ].join('; ');
}

function mapColorTheme(theme: vscode.ColorTheme): PlotterTheme {
  if (
    theme.kind === vscode.ColorThemeKind.Light ||
    theme.kind === vscode.ColorThemeKind.HighContrastLight
  ) {
    return 'light';
  }
  return 'dark';
}

function createSessionId(): string {
  const rand = Math.random().toString(36).slice(2, 10);
  return `${Date.now().toString(36)}-${rand}`;
}

function escapeHtmlAttr(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

interface BroadcastChannelLike {
  postMessage(message: unknown): void;
  close(): void;
}

function tryOpenBroadcastChannel(name: string): BroadcastChannelLike | null {
  const ctor = (globalThis as { BroadcastChannel?: new (n: string) => BroadcastChannelLike })
    .BroadcastChannel;
  if (typeof ctor !== 'function') return null;
  try {
    return new ctor(name);
  } catch {
    return null;
  }
}

export class PlotterWebviewHost implements vscode.Disposable {
  private readonly sessionId: string;
  private readonly broadcastChannelName: string;
  private readonly broadcastChannel: BroadcastChannelLike | null;
  private readonly coalescer: StreamCoalescer;
  private readonly pendingRpc = new Map<string, PendingRpc>();
  private readonly hostDisposables: vscode.Disposable[] = [];

  private panel: vscode.WebviewPanel | undefined;
  private panelDisposables: vscode.Disposable[] = [];
  private rpcCounter = 0;
  private isWebviewReady = false;
  private readyPromise: Promise<void> | undefined;
  private resolveReady: (() => void) | undefined;
  private rejectReady: ((err: Error) => void) | undefined;
  private autoConnectOnInit = false;

  constructor(private readonly context: vscode.ExtensionContext) {
    this.sessionId = createSessionId();
    this.broadcastChannelName = `plotter-stream-${this.sessionId}`;
    this.broadcastChannel =
      vscode.env.uiKind === vscode.UIKind.Web
        ? tryOpenBroadcastChannel(this.broadcastChannelName)
        : null;

    this.coalescer = new StreamCoalescer({
      flushIntervalMs: FLUSH_INTERVAL_MS,
      maxInFlightBatches: MAX_IN_FLIGHT_BATCHES,
      ringBufferCapacity: RING_BUFFER_CAPACITY,
      encodePayload: this.broadcastChannel === null,
      canEmit: () => this.broadcastChannel !== null || (this.panel !== undefined && this.isWebviewReady),
      onEmit: (batch) => {
        if (this.broadcastChannel) {
          // Optional zero-JSON direct channel in same-origin vscode-web environments.
          const copy = batch.bytes.slice();
          this.broadcastChannel.postMessage({
            type: 'plotter:stream-batch',
            seq: batch.seq,
            buffer: copy.buffer,
            byteLength: batch.byteLength,
            timestampMs: batch.timestampMs,
            droppedRawBytes: batch.droppedRawBytes,
          });
          return;
        }
        this.postMessage({
          type: 'plotter:stream-batch',
          seq: batch.seq,
          payloadBase64: batch.payloadBase64,
          byteLength: batch.byteLength,
          timestampMs: batch.timestampMs,
          droppedRawBytes: batch.droppedRawBytes,
        });
      },
    });

    this.hostDisposables.push(
      vscode.window.onDidChangeActiveColorTheme((colorTheme) => {
        if (this.panel) {
          this.postMessage({
            type: 'plotter:theme',
            theme: mapColorTheme(colorTheme),
          });
        }
      })
    );
  }

  async openWorkbench(opts?: {
    viewColumn?: 'beside' | 'active';
    autoConnectRtt?: boolean;
  }): Promise<void> {
    const column =
      opts?.viewColumn === 'beside' ? vscode.ViewColumn.Beside : vscode.ViewColumn.Active;

    if (opts?.autoConnectRtt) {
      this.autoConnectOnInit = true;
    }

    if (this.panel) {
      this.panel.reveal(column, false);
      if (opts?.autoConnectRtt && this.isWebviewReady) {
        await this.sendRpc('connectRtt', {});
      }
      return;
    }

    this.isWebviewReady = false;
    this.readyPromise = new Promise<void>((resolve, reject) => {
      this.resolveReady = resolve;
      this.rejectReady = reject;
    });

    const mediaRoot = vscode.Uri.joinPath(this.context.extensionUri, 'media', 'plotter');
    const panel = vscode.window.createWebviewPanel(
      VIEW_TYPE,
      'ARES Serial & RTT Plotter',
      column,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        enableFindWidget: true,
        localResourceRoots: [mediaRoot, vscode.Uri.joinPath(this.context.extensionUri, 'media')],
      }
    );

    this.panel = panel;
    this.panelDisposables.push(
      panel.onDidDispose(() => this.handlePanelDisposed()),
      panel.webview.onDidReceiveMessage((raw) => {
        void this.handleWebviewMessage(raw as WebviewToHostMessage);
      })
    );

    panel.webview.html = await this.buildHtml(panel.webview, mediaRoot);
  }

  ingestExternalStream(chunk: Uint8Array, timestampMs?: number): void {
    this.coalescer.enqueue(chunk, timestampMs);
  }

  getBackpressureStats(): BackpressureStats {
    return this.coalescer.getStats();
  }

  async loadElf(elfBytes: Uint8Array, fileName: string): Promise<LoadElfResult> {
    await this.ensureReady();
    const res = await this.sendRpc('loadElf', {
      fileName,
      payloadBase64: encodeBase64(elfBytes),
      byteLength: elfBytes.byteLength,
    });
    const obj = (res ?? {}) as Partial<LoadElfResult>;
    return {
      rttAddress: typeof obj.rttAddress === 'number' ? obj.rttAddress : null,
      symbolCount: typeof obj.symbolCount === 'number' ? obj.symbolCount : 0,
    };
  }

  async connectRtt(): Promise<unknown> {
    await this.ensureReady();
    return this.sendRpc('connectRtt', {});
  }

  async exportCsv(): Promise<unknown> {
    await this.ensureReady();
    return this.sendRpc('exportCsv', {});
  }

  async suspendHardwareProbe(reason: string): Promise<void> {
    await this.ensureReady();
    await this.sendRpc('suspendHardwareProbe', { reason });
  }

  async resumeHardwareProbe(): Promise<void> {
    await this.ensureReady();
    await this.sendRpc('resumeHardwareProbe', {});
  }

  async invokeTool(toolName: string, args: Record<string, unknown>): Promise<unknown> {
    await this.ensureReady();
    return this.sendRpc('invokeTool', { toolName, args });
  }

  dispose(): void {
    this.rejectAllPending(new Error('ARES Plotter host disposed.'));
    this.coalescer.dispose();
    this.broadcastChannel?.close();
    this.disposePanelListeners();
    this.panel?.dispose();
    this.panel = undefined;
    for (const d of this.hostDisposables) {
      d.dispose();
    }
    this.hostDisposables.length = 0;
  }

  private async ensureReady(timeoutMs: number = DEFAULT_RPC_TIMEOUT_MS): Promise<void> {
    if (!this.panel) {
      await this.openWorkbench({ viewColumn: 'active' });
    }
    if (this.isWebviewReady) return;
    if (!this.readyPromise) {
      throw new Error('Webview panel is not initialized.');
    }

    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        this.readyPromise,
        new Promise<void>((_, reject) => {
          timer = setTimeout(() => {
            reject(new Error(`Timed out waiting for ARES Plotter webview ready (${timeoutMs}ms).`));
          }, timeoutMs);
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  private sendRpc(
    method:
      | 'loadElf'
      | 'connectRtt'
      | 'exportCsv'
      | 'suspendHardwareProbe'
      | 'resumeHardwareProbe'
      | 'invokeTool',
    params: Record<string, unknown>,
    timeoutMs: number = DEFAULT_RPC_TIMEOUT_MS
  ): Promise<unknown> {
    if (!this.panel || !this.isWebviewReady) {
      return Promise.reject(new Error(`Webview is not ready for RPC method "${method}".`));
    }
    const requestId = `rpc-${++this.rpcCounter}-${Date.now().toString(36)}`;
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRpc.delete(requestId);
        reject(new Error(`RPC "${method}" (${requestId}) timed out after ${timeoutMs}ms.`));
      }, timeoutMs);

      this.pendingRpc.set(requestId, { resolve, reject, timer });
      this.postMessage({
        type: 'plotter:rpc-request',
        requestId,
        method,
        params,
      });
    });
  }

  private postMessage(message: HostToWebviewMessage): void {
    void this.panel?.webview.postMessage(message);
  }

  private async handleWebviewMessage(message: WebviewToHostMessage): Promise<void> {
    if (!message || typeof message !== 'object') return;

    switch (message.type) {
      case 'plotter:ready': {
        this.isWebviewReady = true;
        const theme = mapColorTheme(vscode.window.activeColorTheme);
        this.postMessage({
          type: 'plotter:init',
          sessionId: this.sessionId,
          theme,
          broadcastChannel: this.broadcastChannelName,
          autoConnectRtt: this.autoConnectOnInit,
        });
        this.autoConnectOnInit = false;
        this.resolveReady?.();
        this.resolveReady = undefined;
        this.rejectReady = undefined;
        this.coalescer.resetWindow();
        return;
      }

      case 'plotter:ack': {
        if (typeof message.seq === 'number') {
          this.coalescer.ack(message.seq);
        }
        return;
      }

      case 'plotter:rpc-response': {
        const entry = this.pendingRpc.get(message.requestId);
        if (!entry) return;
        this.pendingRpc.delete(message.requestId);
        clearTimeout(entry.timer);
        if (message.ok) {
          entry.resolve(message.result);
        } else {
          entry.reject(new Error(message.error ?? 'Unknown webview RPC error.'));
        }
        return;
      }

      case 'plotter:save-file': {
        await this.handleSaveFile(message);
        return;
      }

      case 'plotter:open-elf': {
        await this.handleOpenElfDialog(message.requestId);
        return;
      }
    }
  }

  private async handleSaveFile(
    message: Extract<WebviewToHostMessage, { type: 'plotter:save-file' }>
  ): Promise<void> {
    try {
      const targetUri = await vscode.window.showSaveDialog({
        title: 'Save Plotter File',
        defaultUri: vscode.Uri.file(message.defaultName),
        filters: message.filters,
      });
      if (!targetUri) {
        this.postMessage({
          type: 'plotter:save-file-result',
          requestId: message.requestId,
          ok: false,
          canceled: true,
        });
        return;
      }

      const bytes =
        message.encoding === 'base64'
          ? decodeBase64(message.content)
          : new TextEncoder().encode(message.content);
      await vscode.workspace.fs.writeFile(targetUri, bytes);

      this.postMessage({
        type: 'plotter:save-file-result',
        requestId: message.requestId,
        ok: true,
        savedUri: targetUri.toString(),
      });
    } catch (err) {
      this.postMessage({
        type: 'plotter:save-file-result',
        requestId: message.requestId,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private async handleOpenElfDialog(requestId: string): Promise<void> {
    try {
      const picked = await vscode.window.showOpenDialog({
        title: 'Select Firmware ELF / AXF',
        canSelectMany: false,
        canSelectFiles: true,
        canSelectFolders: false,
        filters: {
          'ELF Firmware': ['elf', 'axf', 'out'],
          'All Files': ['*'],
        },
      });
      if (!picked || picked.length === 0) {
        this.postMessage({
          type: 'plotter:open-elf-result',
          requestId,
          ok: false,
          canceled: true,
        });
        return;
      }

      const fileUri = picked[0];
      const bytes = await vscode.workspace.fs.readFile(fileUri);
      const segments = fileUri.path.split('/');
      const fileName = segments[segments.length - 1] || 'firmware.elf';

      this.postMessage({
        type: 'plotter:open-elf-result',
        requestId,
        ok: true,
        fileName,
        payloadBase64: encodeBase64(bytes),
      });
    } catch (err) {
      this.postMessage({
        type: 'plotter:open-elf-result',
        requestId,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private handlePanelDisposed(): void {
    this.isWebviewReady = false;
    this.panel = undefined;
    this.disposePanelListeners();
    this.coalescer.resetWindow();
    this.rejectReady?.(new Error('ARES Plotter panel closed before becoming ready.'));
    this.resolveReady = undefined;
    this.rejectReady = undefined;
    this.readyPromise = undefined;
    this.rejectAllPending(new Error('ARES Plotter webview panel was disposed.'));
  }

  private disposePanelListeners(): void {
    for (const d of this.panelDisposables) {
      d.dispose();
    }
    this.panelDisposables.length = 0;
  }

  private rejectAllPending(error: Error): void {
    for (const entry of this.pendingRpc.values()) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    this.pendingRpc.clear();
  }

  private async buildHtml(webview: vscode.Webview, mediaRoot: vscode.Uri): Promise<string> {
    const csp = buildWebviewCsp(webview.cspSource);
    const theme = mapColorTheme(vscode.window.activeColorTheme);
    const bootstrapAttrs = `data-session-id="${escapeHtmlAttr(this.sessionId)}" data-theme="${theme}" data-broadcast-channel="${escapeHtmlAttr(this.broadcastChannelName)}"`;
    const cspMeta = `<meta http-equiv="Content-Security-Policy" content="${escapeHtmlAttr(csp)}" />`;

    const webviewHtmlUri = vscode.Uri.joinPath(mediaRoot, 'webview.html');
    const indexUri = await vscode.workspace.fs.stat(webviewHtmlUri).then(() => webviewHtmlUri, () => vscode.Uri.joinPath(mediaRoot, 'index.html'));
    try {
      const rawBytes = await vscode.workspace.fs.readFile(indexUri);
      const html = new TextDecoder().decode(rawBytes);
      const baseUri = webview.asWebviewUri(mediaRoot).toString().replace(/\/?$/, '/');
      const rewritten = html
        .replace(/<meta[^>]*http-equiv=["']Content-Security-Policy["'][^>]*>/gi, '')
        .replace(
          /(src|href)="\.?\/?((?!https?:|data:|blob:|#)[^"]+)"/g,
          (_match, attr: string, relPath: string) => `${attr}="${baseUri}${relPath}"`
        )
        .replace(/<html([^>]*)>/i, (_m, attrs: string) => {
          const clean = attrs.replace(/class="[^"]*"/i, '').trim();
          return `<html ${clean} class="${theme}" ${bootstrapAttrs}>`;
        })
        .replace(/<head>/i, `<head>\n    ${cspMeta}`);
      return rewritten;
    } catch {
      return `<!DOCTYPE html>
<html lang="zh-CN" class="${theme}" ${bootstrapAttrs}>
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    ${cspMeta}
    <title>ARES Serial &amp; RTT Plotter</title>
    <style>
      html, body { margin: 0; height: 100%; font-family: system-ui, -apple-system, sans-serif; }
      body.dark, html.dark body { background: #09090b; color: #e4e4e7; }
      html.light body { background: #f8fafc; color: #0f172a; }
      .wrap { display: flex; flex-direction: column; align-items: center; justify-content: center; height: 100%; gap: 8px; padding: 24px; text-align: center; }
      code { padding: 2px 6px; border-radius: 4px; background: rgba(148,163,184,0.18); }
    </style>
  </head>
  <body>
    <div class="wrap">
      <h3>ARES Serial &amp; RTT Plotter</h3>
      <p>Webview bundle not found at <code>media/plotter/index.html</code>.</p>
      <p>Build <code>@plotter/ui</code> and run <code>npm run build:webview</code> inside <code>packages/vscode-ext</code>.</p>
    </div>
  </body>
</html>`;
    }
  }
}
