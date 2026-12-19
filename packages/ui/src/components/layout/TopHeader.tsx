import React, { useEffect, useRef, useState } from 'react';
import {
  Activity,
  AudioWaveform,
  Box,
  Compass,
  Orbit,
  Check,
  Command,
  Copy,
  LayoutGrid,
  LineChart,
  Moon,
  Play,
  Search,
  SlidersHorizontal,
  Square,
  Sun,
  TerminalSquare,
} from 'lucide-react';
import { toast } from 'sonner';
import { aresLogoDark, aresLogoLight } from '../../assets/logos';
import { appController } from '../../controller';
import { getRegisteredWebMcpTools } from '../../mcp';
import { evaluateCaptureReadiness, type PanelId, useAppStore, useT } from '../../store/useAppStore';

export const TopHeader: React.FC = () => {
  const t = useT();
  const theme = useAppStore((s) => s.theme);
  const toggleTheme = useAppStore((s) => s.toggleTheme);
  const toggleLocale = useAppStore((s) => s.toggleLocale);
  const isConnected = useAppStore((s) => s.isConnected);
  const isRecording = useAppStore((s) => s.isRecording);
  const dataSource = useAppStore((s) => s.dataSource);
  const protocol = useAppStore((s) => s.protocol);
  const sampleRateHz = useAppStore((s) => s.sampleRateHz);
  const bufferedPoints = useAppStore((s) => s.bufferedPoints);
  const maxBufferPoints = useAppStore((s) => s.maxBufferPoints);
  const mcpBridgeConnected = useAppStore((s) => s.mcpBridgeConnected);
  const locale = useAppStore((s) => s.locale);
  const customParserCode = useAppStore((s) => s.customParserCode);
  const simConfig = useAppStore((s) => s.simConfig);
  const monitoredSlots = useAppStore((s) => s.monitoredSlots);
  const panels = useAppStore((s) => s.panels);

  const captureReadiness = evaluateCaptureReadiness({
    isRecording,
    dataSource,
    isConnected,
    protocol,
    monitoredSlotsCount: monitoredSlots.length,
    customParserCode,
    simConfig,
    maxBufferPoints,
    locale,
  });

  const setCommandPaletteOpen = useAppStore((s) => s.setCommandPaletteOpen);
  const togglePanelVisible = useAppStore((s) => s.togglePanelVisible);
  const resetWorkspaceLayout = useAppStore((s) => s.resetWorkspaceLayout);

  const [mcpPopoverOpen, setMcpPopoverOpen] = useState(false);
  const [mcpCopied, setMcpCopied] = useState(false);
  const mcpPopoverRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!mcpPopoverOpen) return;
    const onOutside = (ev: MouseEvent) => {
      if (mcpPopoverRef.current && !mcpPopoverRef.current.contains(ev.target as Node)) {
        setMcpPopoverOpen(false);
      }
    };
    document.addEventListener('mousedown', onOutside);
    return () => document.removeEventListener('mousedown', onOutside);
  }, [mcpPopoverOpen]);

  const handleCopyMcpConfig = async () => {
    const configSnippet = JSON.stringify(
      {
        mcpServers: {
          'ares-plotter': {
            command: 'npm',
            args: ['run', 'mcp:bridge'],
          },
        },
      },
      null,
      2
    );
    try {
      await navigator.clipboard.writeText(configSnippet);
      setMcpCopied(true);
      toast.success(t.toast.mcpConfigCopied);
      setTimeout(() => setMcpCopied(false), 1800);
    } catch {
      // Fallback ignored in restricted clipboard contexts
    }
  };

  const bufferPct = Math.min(100, Math.round((bufferedPoints / Math.max(1, maxBufferPoints)) * 100));
  const hardwareActive = dataSource === 'simulated' ? isRecording : isConnected;

  const handleToggleRecord = async () => {
    try {
      if (isRecording) {
        await appController.stopRecording();
      } else {
        await appController.startRecording();
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  };

  const windowToggles: Array<{ id: PanelId; label: string; Icon: React.ElementType }> = [
    { id: 'sidebar', label: t.windows.sidebar, Icon: SlidersHorizontal },
    { id: 'plot', label: t.windows.plot, Icon: LineChart },
    { id: 'terminal', label: t.windows.terminal, Icon: TerminalSquare },
    { id: 'quat', label: t.windows.quat, Icon: Box },
    { id: 'xy', label: t.windows.xy, Icon: Compass },
    { id: 'xyz', label: t.windows.xyz, Icon: Orbit },
    { id: 'fft', label: t.windows.fft, Icon: AudioWaveform },
  ];

  const sidebarVisible = panels.sidebar?.visible ?? true;

  return (
    <header className="instrument-card h-12 shrink-0 px-3.5 flex items-center justify-between gap-2 select-none">
      {/* Left: ARES Signature + Telemetry (Capture button ONLY appears here as compact fallback if sidebar is hidden!) */}
      <div className="flex items-center gap-3 shrink-0">
        <img
          src={theme === 'dark' ? aresLogoDark : aresLogoLight}
          alt="ARES"
          className="h-5 w-auto object-contain shrink-0"
        />

        {!sidebarVisible && (
          <button
            disabled={!captureReadiness.canToggle}
            title={captureReadiness.reason}
            onClick={handleToggleRecord}
            className={`h-7 px-3 rounded-lg text-xs font-semibold inline-flex items-center gap-1.5 transition-all cursor-pointer disabled:opacity-35 disabled:cursor-not-allowed shrink-0 ${
              isRecording
                ? 'bg-orange-500 hover:bg-orange-600 text-white'
                : 'bg-teal-400 hover:bg-teal-300 text-slate-950'
            }`}
          >
            {isRecording ? (
              <>
                <Square className="w-3 h-3 fill-current" />
                <span>{t.sidebar.stopRecord}</span>
              </>
            ) : (
              <>
                <Play className="w-3 h-3 fill-current" />
                <span>{t.sidebar.startRecord}</span>
              </>
            )}
          </button>
        )}

        {/* Sleek Inset Telemetry Strip */}
        <div className="hidden sm:flex items-center h-7 px-2.5 rounded-lg bg-[var(--bg-inset)] border border-[var(--border-control)] divide-x divide-[var(--border-control)] text-[11px] tabular-nums">
          <div className="flex items-center gap-1.5 pr-2">
            <span
              className={`w-1.5 h-1.5 rounded-full ${
                isRecording
                  ? 'bg-teal-400 animate-pulse shadow-[0_0_6px_#2dd4bf]'
                  : hardwareActive
                    ? 'bg-emerald-400'
                    : 'bg-slate-500/60'
              }`}
            />
            <span className="font-mono font-medium uppercase tracking-wider text-[10px] text-[var(--text-secondary)]">
              {dataSource === 'webserial' ? 'UART' : dataSource === 'simulated' ? 'SIM' : 'RTT'}
            </span>
          </div>

          <div className="flex items-center gap-1.5 px-2">
            <Activity className="w-3 h-3 text-[var(--accent-teal)]" />
            <span className="font-mono font-semibold text-[var(--text-primary)]">
              {sampleRateHz.toLocaleString()}
            </span>
            <span className="text-[10px] text-[var(--text-muted)]">Hz</span>
          </div>

          <div className="flex items-center gap-1.5 pl-2">
            <div className="w-12 h-1 rounded-full bg-slate-500/20 overflow-hidden">
              <div
                className="h-full rounded-full bg-gradient-to-r from-teal-400 to-orange-400 transition-all duration-200"
                style={{ width: `${bufferPct}%` }}
              />
            </div>
            <span className="font-mono text-[10px] text-[var(--text-secondary)]">
              {(bufferedPoints / 1000).toFixed(1)}k
            </span>
          </div>
        </div>
      </div>

      {/* Center: Sub-Window Toggle Dock (Individually Open / Close Any Module!) */}
      <div className="min-w-0 flex-1 overflow-x-auto no-scrollbar flex items-center gap-1 p-1 rounded-xl bg-[var(--bg-inset)] border border-[var(--border-control)]">
        {windowToggles.map(({ id, label, Icon }) => {
          const p = panels[id];
          const active = p.visible;
          const isFloat = p.mode === 'floating';
          return (
            <button
              key={id}
              onClick={() => togglePanelVisible(id)}
              className={`h-6 px-2.5 rounded-lg text-[11px] font-medium inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 transition-all cursor-pointer ${
                active
                  ? 'bg-[var(--bg-card)] text-[var(--text-primary)] shadow-2xs border border-[var(--border-card)]'
                  : 'text-[var(--text-muted)] hover:text-[var(--text-secondary)] opacity-65'
              }`}
            >
              <Icon
                className={`w-3.5 h-3.5 ${
                  !active
                    ? ''
                    : isFloat
                      ? 'text-[var(--accent-orange)]'
                      : 'text-[var(--accent-teal)]'
                }`}
              />
              <span className="hidden md:inline">{label}</span>
            </button>
          );
        })}

        <div className="h-3.5 w-px bg-[var(--border-control)] mx-0.5" />

        <button
          onClick={resetWorkspaceLayout}
          title={t.windows.resetLayout}
          className="h-6 w-6 rounded-lg inline-flex items-center justify-center whitespace-nowrap shrink-0 text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors cursor-pointer"
        >
          <LayoutGrid className="w-3.5 h-3.5" />
        </button>
      </div>

      {/* Right: Search + MCP + Locale + Theme */}
      <div className="flex items-center gap-1.5 shrink-0">
        {dataSource !== 'simulated' && protocol === 'aresplot' && (
          <button
            onClick={() => setCommandPaletteOpen(true)}
            title={t.app.searchShortcut}
            className="hidden lg:inline-flex items-center gap-1.5 h-7 px-2.5 rounded-lg bg-[var(--bg-inset)] border border-[var(--border-control)] hover:border-teal-400/40 text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)] transition-all cursor-pointer"
          >
            <Search className="w-3 h-3 text-[var(--text-muted)]" />
            <kbd className="inline-flex items-center gap-0.5 text-[10px] font-mono text-[var(--text-muted)]">
              <Command className="w-2.5 h-2.5" />K
            </kbd>
          </button>
        )}

        <div className="relative hidden sm:block" ref={mcpPopoverRef}>
          <button
            type="button"
            onClick={() => setMcpPopoverOpen((v) => !v)}
            title={t.mcp.panelTitle}
            className={`inline-flex items-center gap-1.5 h-7 px-2.5 rounded-lg bg-[var(--bg-inset)] border transition-colors text-[11px] cursor-pointer ${
              mcpBridgeConnected
                ? 'border-teal-400/45 text-[var(--text-primary)]'
                : 'border-[var(--border-control)] hover:border-teal-400/35 text-[var(--text-secondary)]'
            }`}
          >
            <span
              className={`w-1.5 h-1.5 rounded-full ${
                mcpBridgeConnected ? 'bg-teal-400 shadow-[0_0_6px_#2dd4bf]' : 'bg-teal-500/70'
              }`}
            />
            <span className="font-medium tracking-tight text-[10px]">MCP</span>
          </button>

          {mcpPopoverOpen && (
            <div className="absolute right-0 top-9 z-50 w-76 rounded-xl instrument-card p-3 shadow-xl border border-[var(--border-card)] text-xs space-y-2.5">
              <div className="flex items-center justify-between">
                <span className="font-semibold text-[var(--text-primary)]">{t.mcp.panelTitle}</span>
                <span className="font-mono text-[10px] px-1.5 py-0.5 rounded bg-teal-500/15 text-teal-400">
                  {getRegisteredWebMcpTools().length + 1} tools
                </span>
              </div>

              <div className="space-y-1.5 rounded-lg bg-[var(--bg-inset)] p-2 border border-[var(--border-control)] text-[11px]">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[var(--text-secondary)]">{t.mcp.browserNative}</span>
                  <span className="inline-flex items-center gap-1 font-medium text-teal-400">
                    <span className="w-1.5 h-1.5 rounded-full bg-teal-400" />
                    {t.mcp.browserActive}
                  </span>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[var(--text-secondary)]">{t.mcp.localBridge}</span>
                  <span
                    className={`inline-flex items-center gap-1 font-medium ${
                      mcpBridgeConnected ? 'text-emerald-400' : 'text-[var(--text-muted)]'
                    }`}
                  >
                    <span
                      className={`w-1.5 h-1.5 rounded-full ${
                        mcpBridgeConnected ? 'bg-emerald-400' : 'bg-slate-400/60'
                      }`}
                    />
                    {mcpBridgeConnected ? t.mcp.bridgeOnline : t.mcp.bridgeStandby}
                  </span>
                </div>
              </div>

              <div className="space-y-1">
                <div className="text-[10px] text-[var(--text-muted)]">{t.mcp.startBridgeCmd}</div>
                <code className="block px-2 py-1 rounded bg-[var(--bg-inset)] border border-[var(--border-control)] font-mono text-[11px] text-[var(--text-primary)] select-all">
                  npm run mcp:bridge
                </code>
              </div>

              <button
                type="button"
                onClick={handleCopyMcpConfig}
                className="w-full h-7 rounded-lg bg-teal-400 hover:bg-teal-300 text-slate-950 font-semibold text-[11px] inline-flex items-center justify-center gap-1.5 transition-colors cursor-pointer"
              >
                {mcpCopied ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
                <span>{t.mcp.copyConfig}</span>
              </button>
            </div>
          )}
        </div>

        <button
          onClick={toggleLocale}
          title="切换语言 / Switch Language"
          className="h-7 px-2.5 rounded-lg text-[11px] font-semibold whitespace-nowrap shrink-0 bg-[var(--bg-inset)] border border-[var(--border-control)] hover:bg-[var(--bg-hover)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] transition-colors cursor-pointer"
        >
          {t.app.langSwitch}
        </button>

        <button
          onClick={toggleTheme}
          title={theme === 'dark' ? t.app.themeDark : t.app.themeLight}
          className="h-7 w-7 rounded-lg inline-flex items-center justify-center shrink-0 bg-[var(--bg-inset)] border border-[var(--border-control)] hover:bg-[var(--bg-hover)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] transition-colors cursor-pointer"
        >
          {theme === 'dark' ? (
            <Sun className="w-3.5 h-3.5 text-amber-400" />
          ) : (
            <Moon className="w-3.5 h-3.5 text-slate-600" />
          )}
        </button>
      </div>
    </header>
  );
};
