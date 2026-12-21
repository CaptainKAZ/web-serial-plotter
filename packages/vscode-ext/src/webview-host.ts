import * as vscode from 'vscode';
import type {
  BackpressureStats,
  EncodedDecodedBatch,
  HostToWebviewMessage,
  LoadElfResult,
  PlotterPanelId,
  PlotterTheme,
  RemoteActionName,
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

export const DEFAULT_INSTRUMENT_PANELS: readonly PlotterPanelId[] = ['plot', 'terminal', 'quat'];

export const PANEL_TITLES: Record<PlotterPanelId, string> = {
  sidebar: 'ARES: Control & Tuning',
  plot: 'ARES: Waveform Scope',
  terminal: 'ARES: Stream Terminal',
  quat: 'ARES: 3D Attitude',
  xy: 'ARES: XY Trajectory',
  xyz: 'ARES: 3D Trajectory',
  fft: 'ARES: FFT Spectrum',
};

interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  clientId: string;
}

interface ClientEntry {
  clientId: string;
  panelId: PlotterPanelId;
  webview: vscode.Webview;
  panel?: vscode.WebviewPanel;
  view?: vscode.WebviewView;
  coalescer: StreamCoalescer;
  isReady: boolean;
  readySeq: number;
  disposables: vscode.Disposable[];
}

/**
 * Generates the strict CSP policy required for ARES Plotter Webview.
 * Note: intentionally forbids `'unsafe-eval'`, allows `'wasm-unsafe-eval'` for ELF WASM.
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

function tryCreateBroadcastChannel(name: string): BroadcastChannelLike | null {
  if (vscode.env.uiKind !== vscode.UIKind.Web) return null;
  const ctor = (globalThis as { BroadcastChannel?: new (channelName: string) => BroadcastChannelLike }).BroadcastChannel;
  if (typeof ctor !== 'function') return null;
  try {
    return new ctor(name);
  } catch {
    return null;
  }
}

export class PlotterWebviewHost implements vscode.WebviewViewProvider, vscode.Disposable {
  private readonly clients = new Map<PlotterPanelId, ClientEntry>();
  private readonly clientsById = new Map<string, ClientEntry>();
  private readonly hostDisposables: vscode.Disposable[] = [];
  private readonly pendingRpc = new Map<string, PendingRpc>();
  private readonly sessionId = createSessionId();
  private readonly broadcastChannelName = `plotter-stream-${this.sessionId}`;
  private readonly broadcastChannel: BroadcastChannelLike | null;
  private sharedStateCache: Record<string, unknown> = {};
  private leaderClientId = '';
  private readyCounter = 0;
  private clientSeq = 0;
  private rpcCounter = 0;
  private autoConnectOnInit = false;
  private pendingElf: { fileName: string; bytes: Uint8Array } | null = null;
  private primaryTotalIngested = 0;
  private primaryDroppedRaw = 0;

  constructor(private readonly context: vscode.ExtensionContext) {
    this.broadcastChannel = tryCreateBroadcastChannel(this.broadcastChannelName);

    this.hostDisposables.push(
      vscode.window.onDidChangeActiveColorTheme((colorTheme) => {
        const theme = mapColorTheme(colorTheme);
        for (const client of this.clientsById.values()) {
          this.postToClient(client, { type: 'plotter:theme', theme });
        }
      })
    );
  }

  async resolveWebviewView(
    webviewView: vscode.WebviewView,
    _context: vscode.WebviewViewResolveContext,
    _token: vscode.CancellationToken
  ): Promise<void> {
    const mediaRoot = vscode.Uri.joinPath(this.context.extensionUri, 'media', 'plotter');
    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: [mediaRoot, vscode.Uri.joinPath(this.context.extensionUri, 'media')],
    };

    const existing = this.clients.get('sidebar');
    if (existing) {
      this.removeClient(existing);
    }

    const entry = this.registerClient('sidebar', webviewView.webview, undefined, webviewView);
    entry.disposables.push(
      webviewView.onDidDispose(() => this.removeClient(entry)),
      webviewView.webview.onDidReceiveMessage((raw) => {
        void this.handleWebviewMessage(entry, raw as WebviewToHostMessage);
      })
    );

    webviewView.webview.html = await this.buildHtml(
      webviewView.webview,
      mediaRoot,
      'sidebar',
      entry.clientId
    );
  }

  /**
   * Opens the default 3 native instrument tabs (`plot`, `terminal`, `quat`).
   * Never opens `xy`, `xyz`, or `fft` by default.
   */
  async openWorkbench(opts?: {
    viewColumn?: 'beside' | 'active';
    autoConnectRtt?: boolean;
  }): Promise<void> {
    if (opts?.autoConnectRtt) {
      this.autoConnectOnInit = true;
    }
    const column = opts?.viewColumn === 'beside' ? 'beside' : 'active';
    for (const panelId of DEFAULT_INSTRUMENT_PANELS) {
      await this.openPanel(panelId, { viewColumn: column, preserveFocus: panelId !== 'plot' });
    }
    const plotEntry = this.clients.get('plot');
    plotEntry?.panel?.reveal(
      column === 'beside' ? vscode.ViewColumn.Beside : vscode.ViewColumn.Active,
      false
    );
    if (opts?.autoConnectRtt) {
      const leader = this.getLeaderClient();
      if (leader && leader.isReady) {
        await this.sendRpcToClient(leader, 'connectRtt', {});
      }
    }
  }

  async openPanel(
    panelId: PlotterPanelId,
    opts?: { viewColumn?: 'beside' | 'active'; preserveFocus?: boolean }
  ): Promise<void> {
    if (panelId === 'sidebar') {
      const sidebar = this.clients.get('sidebar');
      if (sidebar?.view) {
        sidebar.view.show(opts?.preserveFocus ?? false);
        return;
      }
      await vscode.commands.executeCommand('workbench.view.extension.serial-plotter');
      return;
    }

    const column =
      opts?.viewColumn === 'beside' ? vscode.ViewColumn.Beside : vscode.ViewColumn.Active;

    const existing = this.clients.get(panelId);
    if (existing?.panel) {
      existing.panel.reveal(column, opts?.preserveFocus ?? false);
      return;
    }

    const mediaRoot = vscode.Uri.joinPath(this.context.extensionUri, 'media', 'plotter');
    const panel = vscode.window.createWebviewPanel(
      `${VIEW_TYPE}.${panelId}`,
      PANEL_TITLES[panelId],
      { viewColumn: column, preserveFocus: opts?.preserveFocus ?? false },
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        enableFindWidget: panelId === 'terminal',
        localResourceRoots: [mediaRoot, vscode.Uri.joinPath(this.context.extensionUri, 'media')],
      }
    );

    const entry = this.registerClient(panelId, panel.webview, panel, undefined);
    entry.disposables.push(
      panel.onDidDispose(() => this.removeClient(entry)),
      panel.webview.onDidReceiveMessage((raw) => {
        void this.handleWebviewMessage(entry, raw as WebviewToHostMessage);
      })
    );

    panel.webview.html = await this.buildHtml(panel.webview, mediaRoot, panelId, entry.clientId);
  }

  ingestExternalStream(chunk: Uint8Array, timestampMs?: number): void {
    this.primaryTotalIngested += chunk.byteLength;
    const leader = this.getLeaderClient();
    if (leader) {
      leader.coalescer.enqueue(chunk, timestampMs);
      return;
    }
    const first = this.clientsById.values().next().value;
    if (first) {
      first.coalescer.enqueue(chunk, timestampMs);
    }
  }

  getBackpressureStats(): BackpressureStats {
    const leader = this.getLeaderClient();
    if (leader) return leader.coalescer.getStats();
    return {
      inFlightBatches: 0,
      droppedRawBytes: this.primaryDroppedRaw,
      totalIngestedBytes: this.primaryTotalIngested,
    };
  }

  async loadElf(elfBytes: Uint8Array, fileName: string): Promise<LoadElfResult> {
    const leader = this.getLeaderClient();
    if (!leader) {
      // Cache silently without opening/stealing focus to Waveform Scope; sync once user opens Plotter
      this.pendingElf = { fileName, bytes: elfBytes.slice() };
      return { rttAddress: null, symbolCount: 0 };
    }
    this.pendingElf = null;
    const res = await this.sendRpcToClient(leader, 'loadElf', {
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
    const leader = await this.ensureLeaderReady();
    return this.sendRpcToClient(leader, 'connectRtt', {});
  }

  async exportCsv(): Promise<unknown> {
    const leader = await this.ensureLeaderReady();
    return this.sendRpcToClient(leader, 'exportCsv', {});
  }

  async suspendHardwareProbe(reason: string): Promise<void> {
    const allClients = Array.from(this.clientsById.values());
    if (allClients.length === 0) return;
    await Promise.allSettled(
      allClients.map((client) =>
        this.sendRpcToClient(client, 'suspendHardwareProbe', { reason }, 5000)
      )
    );
  }

  async resumeHardwareProbe(): Promise<void> {
    const leader = this.getLeaderClient();
    if (!leader) return;
    await this.sendRpcToClient(leader, 'resumeHardwareProbe', {}, 8000);
  }

  async getHardwareStatus(): Promise<{ hardwareConnected: boolean; openedProbeCount: number }> {
    const allClients = Array.from(this.clientsById.values());
    if (allClients.length === 0) {
      return { hardwareConnected: false, openedProbeCount: 0 };
    }
    const results = await Promise.allSettled(
      allClients.map((client) =>
        this.sendRpcToClient(client, 'getHardwareStatus', {}, 1500)
      )
    );
    let hardwareConnected = false;
    let openedProbeCount = 0;
    for (const r of results) {
      if (r.status === 'fulfilled' && r.value && typeof r.value === 'object') {
        const obj = r.value as { hardwareConnected?: boolean; openedProbeCount?: number };
        if (obj.hardwareConnected) hardwareConnected = true;
        if (typeof obj.openedProbeCount === 'number' && Number.isFinite(obj.openedProbeCount)) {
          openedProbeCount += obj.openedProbeCount;
        }
      }
    }
    return { hardwareConnected: hardwareConnected || openedProbeCount > 0, openedProbeCount };
  }

  hasActiveClient(): boolean {
    return this.clientsById.size > 0;
  }

  async invokeTool(toolName: string, args: Record<string, unknown>): Promise<unknown> {
    // Read-only telemetry queries must never force-open the 3 default workbench panels
    // when the user has not opened ARES Plotter yet (e.g. Perfetto / MCP background checks).
    if (
      this.clientsById.size === 0 &&
      (toolName === 'get_channel_stats' || toolName === 'get_fft_report')
    ) {
      return {
        active: false,
        channels: [],
        message: 'ARES Plotter is not open.',
      };
    }
    const leader = await this.ensureLeaderReady();
    return this.sendRpcToClient(leader, 'invokeTool', { toolName, args });
  }

  dispose(): void {
    this.rejectAllPending(new Error('ARES Plotter host disposed.'));
    this.broadcastChannel?.close();
    const entries = Array.from(this.clientsById.values());
    for (const entry of entries) {
      entry.coalescer.dispose();
      for (const d of entry.disposables) d.dispose();
      entry.panel?.dispose();
    }
    this.clients.clear();
    this.clientsById.clear();
    for (const d of this.hostDisposables) d.dispose();
    this.hostDisposables.length = 0;
  }

  private registerClient(
    panelId: PlotterPanelId,
    webview: vscode.Webview,
    panel?: vscode.WebviewPanel,
    view?: vscode.WebviewView
  ): ClientEntry {
    const clientId = `${panelId}-${++this.clientSeq}-${Date.now().toString(36)}`;
    const entry: ClientEntry = {
      clientId,
      panelId,
      webview,
      panel,
      view,
      isReady: false,
      readySeq: 0,
      disposables: [],
      coalescer: null as unknown as StreamCoalescer,
    };

    entry.coalescer = new StreamCoalescer({
      flushIntervalMs: FLUSH_INTERVAL_MS,
      maxInFlightBatches: MAX_IN_FLIGHT_BATCHES,
      ringBufferCapacity: RING_BUFFER_CAPACITY,
      encodePayload: this.broadcastChannel === null,
      canEmit: () => this.broadcastChannel !== null || entry.isReady,
      onEmit: (batch) => {
        if (batch.droppedRawBytes > 0) this.primaryDroppedRaw = batch.droppedRawBytes;
        if (this.broadcastChannel) {
          const copy = batch.bytes.slice();
          this.broadcastChannel.postMessage({
            type: 'plotter:stream-batch',
            targetClientId: entry.clientId,
            seq: batch.seq,
            buffer: copy.buffer,
            byteLength: batch.byteLength,
            timestampMs: batch.timestampMs,
            droppedRawBytes: batch.droppedRawBytes,
          });
          return;
        }
        this.postToClient(entry, {
          type: 'plotter:stream-batch',
          seq: batch.seq,
          payloadBase64: batch.payloadBase64,
          byteLength: batch.byteLength,
          timestampMs: batch.timestampMs,
          droppedRawBytes: batch.droppedRawBytes,
        });
      },
    });

    this.clients.set(panelId, entry);
    this.clientsById.set(clientId, entry);
    return entry;
  }

  private removeClient(entry: ClientEntry): void {
    entry.coalescer.dispose();
    for (const d of entry.disposables) d.dispose();
    entry.disposables.length = 0;

    if (this.clients.get(entry.panelId) === entry) this.clients.delete(entry.panelId);
    this.clientsById.delete(entry.clientId);

    for (const [reqId, pending] of this.pendingRpc.entries()) {
      if (pending.clientId === entry.clientId) {
        clearTimeout(pending.timer);
        pending.reject(new Error(`Client "${entry.clientId}" disposed.`));
        this.pendingRpc.delete(reqId);
      }
    }

    if (this.leaderClientId === entry.clientId) {
      this.electLeader();
    }
  }

  private getLeaderClient(): ClientEntry | undefined {
    const byId = this.clientsById.get(this.leaderClientId);
    return byId && byId.isReady ? byId : undefined;
  }

  private electLeader(): void {
    const sidebar = this.clients.get('sidebar');
    let nextLeader: ClientEntry | undefined;
    if (sidebar && sidebar.isReady) {
      nextLeader = sidebar;
    } else {
      for (const client of this.clientsById.values()) {
        if (!client.isReady) continue;
        if (!nextLeader || client.readySeq < nextLeader.readySeq) nextLeader = client;
      }
    }
    const nextId = nextLeader?.clientId ?? '';
    if (nextId === this.leaderClientId) return;
    this.leaderClientId = nextId;
    for (const client of this.clientsById.values()) {
      if (!client.isReady) continue;
      this.postToClient(client, {
        type: 'plotter:leader-change',
        leaderClientId: nextId,
        isLeader: client.clientId === nextId,
      });
    }
  }

  private async ensureLeaderReady(timeoutMs: number = DEFAULT_RPC_TIMEOUT_MS): Promise<ClientEntry> {
    const existing = this.getLeaderClient();
    if (existing) return existing;
    if (this.clientsById.size === 0) {
      await this.openWorkbench({ viewColumn: 'active' });
    }
    const started = Date.now();
    while (Date.now() - started < timeoutMs) {
      const leader = this.getLeaderClient();
      if (leader) return leader;
      await new Promise((r) => setTimeout(r, 40));
    }
    throw new Error(`Timed out waiting for ARES Plotter webview ready (${timeoutMs}ms).`);
  }

  private sendRpcToClient(
    client: ClientEntry,
    method: Extract<HostToWebviewMessage, { type: 'plotter:rpc-request' }>['method'],
    params: Record<string, unknown>,
    timeoutMs: number = DEFAULT_RPC_TIMEOUT_MS
  ): Promise<unknown> {
    if (!client.isReady) {
      return Promise.reject(new Error(`Client "${client.clientId}" is not ready for RPC "${method}".`));
    }
    const requestId = `rpc-${++this.rpcCounter}-${Date.now().toString(36)}`;
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRpc.delete(requestId);
        reject(new Error(`RPC "${method}" (${requestId}) timed out after ${timeoutMs}ms.`));
      }, timeoutMs);
      this.pendingRpc.set(requestId, { resolve, reject, timer, clientId: client.clientId });
      this.postToClient(client, { type: 'plotter:rpc-request', requestId, method, params });
    });
  }

  private postToClient(client: ClientEntry, message: HostToWebviewMessage): void {
    void client.webview.postMessage(message);
  }

  private async syncSnapshotToNewClient(follower: ClientEntry): Promise<void> {
    const leader = this.getLeaderClient();
    if (!leader || leader.clientId === follower.clientId) return;
    try {
      const snap = await this.sendRpcToClient(leader, 'exportSnapshot', { maxPoints: 16384 }, 5000);
      if (snap && follower.isReady) {
        await this.sendRpcToClient(follower, 'importSnapshot', { snapshot: snap }, 5000);
      }
    } catch {
      // Non-fatal
    }
  }

  private async handleWebviewMessage(
    sender: ClientEntry,
    message: WebviewToHostMessage
  ): Promise<void> {
    if (!message || typeof message !== 'object') return;
    switch (message.type) {
      case 'plotter:ready': {
        sender.isReady = true;
        sender.readySeq = ++this.readyCounter;
        this.electLeader();
        const theme = mapColorTheme(vscode.window.activeColorTheme);
        this.postToClient(sender, {
          type: 'plotter:init',
          sessionId: this.sessionId,
          clientId: sender.clientId,
          panelId: sender.panelId,
          leaderClientId: this.leaderClientId,
          isLeader: sender.clientId === this.leaderClientId,
          theme,
          broadcastChannel: this.broadcastChannelName,
          sharedState: this.sharedStateCache,
          autoConnectRtt: this.autoConnectOnInit && sender.clientId === this.leaderClientId,
        });
        if (sender.clientId === this.leaderClientId) {
          this.autoConnectOnInit = false;
          if (this.pendingElf) {
            const queued = this.pendingElf;
            this.pendingElf = null;
            void this.sendRpcToClient(sender, 'loadElf', {
              fileName: queued.fileName,
              payloadBase64: encodeBase64(queued.bytes),
              byteLength: queued.bytes.byteLength,
            }).catch(() => {});
          }
        }
        sender.coalescer.resetWindow();
        if (sender.clientId !== this.leaderClientId) {
          void this.syncSnapshotToNewClient(sender);
        }
        return;
      }
      case 'plotter:ack': {
        if (typeof message.seq === 'number') sender.coalescer.ack(message.seq);
        return;
      }
      case 'plotter:open-panel': {
        await this.openPanel(message.panelId, { viewColumn: 'active' });
        return;
      }
      case 'plotter:shared-state': {
        if (message.patch && typeof message.patch === 'object') {
          if (message.patch.__action !== 'clearBuffers' && message.patch.__action !== 'clearBuffer') {
            this.sharedStateCache = { ...this.sharedStateCache, ...message.patch };
          }
          for (const client of this.clientsById.values()) {
            if (!client.isReady || client.clientId === sender.clientId) continue;
            this.postToClient(client, {
              type: 'plotter:shared-state',
              senderClientId: sender.clientId,
              patch: message.patch,
            });
          }
        }
        return;
      }
      case 'plotter:decoded-batch': {
        if (sender.clientId !== this.leaderClientId) return;
        this.broadcastDecodedBatch(sender, message.batch);
        return;
      }
      case 'plotter:remote-action': {
        const leader = this.getLeaderClient();
        if (leader && leader.clientId !== sender.clientId) {
          void this.forwardRemoteAction(leader, message.action, message.payload);
        }
        return;
      }
      case 'plotter:rpc-response': {
        const entry = this.pendingRpc.get(message.requestId);
        if (!entry) return;
        this.pendingRpc.delete(message.requestId);
        clearTimeout(entry.timer);
        if (message.ok) entry.resolve(message.result);
        else entry.reject(new Error(message.error ?? 'Unknown webview RPC error.'));
        return;
      }
      case 'plotter:save-file': {
        await this.handleSaveFile(sender, message);
        return;
      }
      case 'plotter:open-elf': {
        await this.handleOpenElfDialog(sender, message.requestId);
        return;
      }
    }
  }

  private broadcastDecodedBatch(sender: ClientEntry, batch: EncodedDecodedBatch): void {
    if (this.broadcastChannel) {
      this.broadcastChannel.postMessage({
        type: 'plotter:decoded-batch',
        senderClientId: sender.clientId,
        batch,
      });
    }
    for (const client of this.clientsById.values()) {
      if (!client.isReady || client.clientId === sender.clientId) continue;
      this.postToClient(client, { type: 'plotter:decoded-batch', batch });
    }
  }

  private async forwardRemoteAction(
    leader: ClientEntry,
    action: RemoteActionName,
    payload?: Record<string, unknown>
  ): Promise<void> {
    try {
      await this.sendRpcToClient(leader, 'remoteAction', { action, payload: payload ?? {} }, 10000);
    } catch {
      // Surfacing inside leader toast
    }
  }

  private async handleSaveFile(
    sender: ClientEntry,
    message: Extract<WebviewToHostMessage, { type: 'plotter:save-file' }>
  ): Promise<void> {
    try {
      const targetUri = await vscode.window.showSaveDialog({
        title: 'Save Plotter File',
        defaultUri: vscode.Uri.file(message.defaultName),
        filters: message.filters,
      });
      if (!targetUri) {
        this.postToClient(sender, {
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
      this.postToClient(sender, {
        type: 'plotter:save-file-result',
        requestId: message.requestId,
        ok: true,
        savedUri: targetUri.toString(),
      });
    } catch (err) {
      this.postToClient(sender, {
        type: 'plotter:save-file-result',
        requestId: message.requestId,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private async handleOpenElfDialog(sender: ClientEntry, requestId: string): Promise<void> {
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
        this.postToClient(sender, {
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
      this.postToClient(sender, {
        type: 'plotter:open-elf-result',
        requestId,
        ok: true,
        fileName,
        payloadBase64: encodeBase64(bytes),
      });
    } catch (err) {
      this.postToClient(sender, {
        type: 'plotter:open-elf-result',
        requestId,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private rejectAllPending(error: Error): void {
    for (const entry of this.pendingRpc.values()) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    this.pendingRpc.clear();
  }

  private async buildHtml(
    webview: vscode.Webview,
    mediaRoot: vscode.Uri,
    panelId: PlotterPanelId,
    clientId: string
  ): Promise<string> {
    const csp = buildWebviewCsp(webview.cspSource);
    const theme = mapColorTheme(vscode.window.activeColorTheme);
    const bootstrapAttrs = [
      `data-session-id="${escapeHtmlAttr(this.sessionId)}"`,
      `data-client-id="${escapeHtmlAttr(clientId)}"`,
      `data-single-panel="${escapeHtmlAttr(panelId)}"`,
      `data-theme="${theme}"`,
      `data-broadcast-channel="${escapeHtmlAttr(this.broadcastChannelName)}"`,
    ].join(' ');
    const cspMeta = `<meta http-equiv="Content-Security-Policy" content="${escapeHtmlAttr(csp)}" />`;

    const webviewHtmlUri = vscode.Uri.joinPath(mediaRoot, 'webview.html');
    const indexUri = await vscode.workspace.fs
      .stat(webviewHtmlUri)
      .then(() => webviewHtmlUri, () => vscode.Uri.joinPath(mediaRoot, 'index.html'));
    try {
      const rawBytes = await vscode.workspace.fs.readFile(indexUri);
      const html = new TextDecoder().decode(rawBytes);
      const baseUri = webview.asWebviewUri(mediaRoot).toString().replace(/\/?$/, '/');
      const baseTag = `<base href="${escapeHtmlAttr(baseUri)}" />`;
      return html
        .replace(/<meta[^>]*http-equiv=["']Content-Security-Policy["'][^>]*>/gi, '')
        .replace(
          /(src|href)="\.?\/?((?!https?:|data:|blob:|#)[^"]+)"/g,
          (_match, attr: string, relPath: string) => `${attr}="${baseUri}${relPath}"`
        )
        .replace(/<html([^>]*)>/i, (_m, attrs: string) => {
          const clean = attrs.replace(/class="[^"]*"/i, '').trim();
          return `<html ${clean} class="${theme}" ${bootstrapAttrs}>`;
        })
        .replace(/<head>/i, `<head>\n    ${baseTag}\n    ${cspMeta}`);
    } catch {
      return `<!DOCTYPE html>
<html lang="zh-CN" class="${theme}" ${bootstrapAttrs}>
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    ${cspMeta}
    <title>${escapeHtmlAttr(PANEL_TITLES[panelId])}</title>
  </head>
  <body>
    <p>Webview bundle not found at <code>media/plotter/webview.html</code>.</p>
  </body>
</html>`;
    }
  }
}
