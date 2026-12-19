import * as vscode from 'vscode';
import type { SerialPlotterExtensionApi } from './api';
import { PlotterWebviewHost } from './webview-host';

export type { SerialPlotterExtensionApi } from './api';

interface SidebarActionItem {
  readonly label: string;
  readonly description: string;
  readonly icon: string;
  readonly command: string;
}

const SIDEBAR_ACTIONS: readonly SidebarActionItem[] = [
  {
    label: 'Open Workbench',
    description: 'Launch oscilloscope & AresPlot panel',
    icon: 'pulse',
    command: 'serialPlotter.open',
  },
  {
    label: 'Load ELF Symbols',
    description: 'Parse .elf / .axf for RTT & watch addresses',
    icon: 'file-binary',
    command: 'serialPlotter.loadElf',
  },
  {
    label: 'Connect RTT',
    description: 'Attach SEGGER RTT telemetry channel',
    icon: 'plug',
    command: 'serialPlotter.connectRtt',
  },
  {
    label: 'Export CSV',
    description: 'Save captured waveform samples',
    icon: 'export',
    command: 'serialPlotter.exportCsv',
  },
];

class PlotterSidebarProvider implements vscode.TreeDataProvider<SidebarActionItem> {
  getTreeItem(element: SidebarActionItem): vscode.TreeItem {
    const item = new vscode.TreeItem(element.label, vscode.TreeItemCollapsibleState.None);
    item.description = element.description;
    item.tooltip = element.description;
    item.iconPath = new vscode.ThemeIcon(element.icon);
    item.command = {
      title: element.label,
      command: element.command,
    };
    return item;
  }

  getChildren(): SidebarActionItem[] {
    return [...SIDEBAR_ACTIONS];
  }
}

let activeHost: PlotterWebviewHost | undefined;

export function activate(context: vscode.ExtensionContext): SerialPlotterExtensionApi {
  const host = new PlotterWebviewHost(context);
  activeHost = host;
  context.subscriptions.push(host);

  context.subscriptions.push(
    vscode.window.registerTreeDataProvider('serialPlotter.sidebar', new PlotterSidebarProvider())
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('serialPlotter.open', async (opts?: unknown) => {
      const parsed =
        opts && typeof opts === 'object'
          ? (opts as { viewColumn?: 'beside' | 'active'; autoConnectRtt?: boolean })
          : undefined;
      await host.openWorkbench(parsed);
    }),

    vscode.commands.registerCommand('serialPlotter.loadElf', async (target?: unknown) => {
      let fileUri =
        target && typeof target === 'object' && 'path' in target ? (target as vscode.Uri) : undefined;
      if (!fileUri) {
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
        fileUri = picked?.[0];
      }
      if (!fileUri) return;

      const bytes = await vscode.workspace.fs.readFile(fileUri);
      const parts = fileUri.path.split('/');
      const fileName = parts[parts.length - 1] || 'firmware.elf';

      try {
        const result = await host.loadElf(bytes, fileName);
        const rttInfo =
          result.rttAddress !== null
            ? `RTT @ 0x${result.rttAddress.toString(16).toUpperCase()}`
            : 'RTT address not found';
        void vscode.window.showInformationMessage(
          `ARES Plotter loaded ${fileName}: ${result.symbolCount} symbols (${rttInfo}).`
        );
      } catch (err) {
        void vscode.window.showErrorMessage(
          `ARES Plotter failed to load ${fileName}: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }),

    vscode.commands.registerCommand('serialPlotter.connectRtt', async () => {
      try {
        await host.connectRtt();
      } catch (err) {
        void vscode.window.showErrorMessage(
          `ARES Plotter RTT connect failed: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }),

    vscode.commands.registerCommand('serialPlotter.exportCsv', async () => {
      try {
        await host.exportCsv();
      } catch (err) {
        void vscode.window.showErrorMessage(
          `ARES Plotter CSV export failed: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    })
  );

  const api: SerialPlotterExtensionApi = {
    openWorkbench: (opts) => host.openWorkbench(opts),
    loadElf: (elfBytes, fileName) => host.loadElf(elfBytes, fileName),
    ingestExternalStream: (chunk, timestampMs) => host.ingestExternalStream(chunk, timestampMs),
    suspendHardwareProbe: (reason) => host.suspendHardwareProbe(reason),
    resumeHardwareProbe: () => host.resumeHardwareProbe(),
    invokeTool: (toolName, args) => host.invokeTool(toolName, args),
    getBackpressureStats: () => host.getBackpressureStats(),
    openSession: async (options) => {
      await host.openWorkbench({ viewColumn: "beside", autoConnectRtt: options?.mode === "rtt" });
      return { connected: true, mode: options?.mode ?? "rtt" };
    },
    configureMathViews: (config) => host.invokeTool("configure_math_views", config),
    getChannelStats: (channels) => host.invokeTool("get_channel_stats", { channels }),
    getFftReport: (channel, options) => host.invokeTool("get_fft_report", { channel, ...(options ?? {}) }),
    getStatus: async () => ({
      connected: true,
      mode: "vscode-webview",
      ...host.getBackpressureStats(),
    }),
  };

  return api;
}

export function deactivate(): void {
  activeHost?.dispose();
  activeHost = undefined;
}
