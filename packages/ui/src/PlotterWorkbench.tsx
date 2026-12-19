import React, { useEffect, useRef } from 'react';
import { Panel, PanelGroup, PanelResizeHandle } from 'react-resizable-panels';
import { Toaster } from 'sonner';
import { LayoutGrid, ShieldAlert } from 'lucide-react';
import { appController } from './controller';
import { TopHeader } from './components/layout/TopHeader';
import { ControlSidebar } from './components/layout/ControlSidebar';
import { WaveformScope } from './components/plot/WaveformScope';
import { StreamTerminal } from './components/terminal/StreamTerminal';
import { QuaternionAttitudeView } from './components/quaternion/QuaternionAttitudeView';
import { XyTrajectoryView } from './components/xy/XyTrajectoryView';
import { XyzTrajectoryView } from './components/xyz/XyzTrajectoryView';
import { FftSpectrumView } from './components/fft/FftSpectrumView';
import { SymbolCommandModal } from './components/aresplot/SymbolCommandModal';
import { SinglePanelProvider } from './context/SinglePanelContext';
import { initDualModeWebMcp } from './mcp';
import { type PanelId, useAppStore, useT } from './store/useAppStore';
import type { PlotterHostBridge } from './types/hostBridge';

export interface PlotterWorkbenchProps {
  hostMode?: 'standalone' | 'vscode';
  hostBridge?: PlotterHostBridge;
  compact?: boolean;
  singlePanel?: PanelId;
}

function renderPanelById(id: PanelId): React.ReactNode {
  switch (id) {
    case 'sidebar':
      return <ControlSidebar key="sidebar" />;
    case 'plot':
      return <WaveformScope key="plot" />;
    case 'terminal':
      return <StreamTerminal key="terminal" />;
    case 'quat':
      return <QuaternionAttitudeView key="quat" />;
    case 'xy':
      return <XyTrajectoryView key="xy" />;
    case 'xyz':
      return <XyzTrajectoryView key="xyz" />;
    case 'fft':
      return <FftSpectrumView key="fft" />;
  }
}

const ColHandle: React.FC = () => (
  <PanelResizeHandle className="w-2 flex items-center justify-center group cursor-col-resize">
    <div className="w-0.5 h-8 rounded-full bg-transparent group-hover:bg-teal-400/60 group-active:bg-teal-400 transition-colors" />
  </PanelResizeHandle>
);

const RowHandle: React.FC = () => (
  <PanelResizeHandle className="h-2 flex items-center justify-center group cursor-row-resize">
    <div className="h-0.5 w-8 rounded-full bg-transparent group-hover:bg-teal-400/60 group-active:bg-teal-400 transition-colors" />
  </PanelResizeHandle>
);

/**
 * 泛化停靠网格布局：支持 0..N (>=5) 个面板的自适应多行多列分栏。
 */
function renderPanelRows(ids: PanelId[], keyPrefix: string): React.ReactNode {
  if (ids.length === 1) {
    return <div className="h-full w-full flex">{renderPanelById(ids[0])}</div>;
  }
  const perRow = ids.length <= 2 ? ids.length : ids.length <= 4 ? 2 : 3;
  const rows: PanelId[][] = [];
  for (let i = 0; i < ids.length; i += perRow) {
    rows.push(ids.slice(i, i + perRow));
  }
  if (rows.length === 1) {
    return (
      <PanelGroup direction="horizontal" key={`${keyPrefix}-r1-${ids.join('-')}`}>
        {rows[0].map((id, idx) => (
          <React.Fragment key={id}>
            {idx > 0 && <ColHandle />}
            <Panel defaultSize={100 / rows[0].length} minSize={15} className="flex">
              {renderPanelById(id)}
            </Panel>
          </React.Fragment>
        ))}
      </PanelGroup>
    );
  }
  return (
    <PanelGroup direction="vertical" key={`${keyPrefix}-v-${ids.join('-')}`}>
      {rows.map((row, rIdx) => (
        <React.Fragment key={`row-${rIdx}`}>
          {rIdx > 0 && <RowHandle />}
          <Panel defaultSize={100 / rows.length} minSize={18} className="flex">
            {row.length === 1 ? (
              <div className="h-full w-full flex">{renderPanelById(row[0])}</div>
            ) : (
              <PanelGroup direction="horizontal" key={`${keyPrefix}-r${rIdx}-${row.join('-')}`}>
                {row.map((id, cIdx) => (
                  <React.Fragment key={id}>
                    {cIdx > 0 && <ColHandle />}
                    <Panel defaultSize={100 / row.length} minSize={15} className="flex">
                      {renderPanelById(id)}
                    </Panel>
                  </React.Fragment>
                ))}
              </PanelGroup>
            )}
          </Panel>
        </React.Fragment>
      ))}
    </PanelGroup>
  );
}

export const PlotterWorkbench: React.FC<PlotterWorkbenchProps> = ({
  hostMode = 'standalone',
  hostBridge,
  compact: compactProp,
  singlePanel,
}) => {
  const effectiveSinglePanel = singlePanel ?? hostBridge?.singlePanel;
  const t = useT();
  const theme = useAppStore((s) => s.theme);
  const panels = useAppStore((s) => s.panels);
  const dockOrder = useAppStore((s) => s.dockOrder);
  const compactMode = useAppStore((s) => s.compactMode);
  const pendingPermissionPrompt = useAppStore((s) => s.pendingPermissionPrompt);
  const resetWorkspaceLayout = useAppStore((s) => s.resetWorkspaceLayout);

  const rootRef = useRef<HTMLDivElement | null>(null);

  // Sync dark/light theme class
  useEffect(() => {
    const root = document.documentElement;
    if (theme === 'dark') {
      root.classList.add('dark');
    } else {
      root.classList.remove('dark');
    }
  }, [theme]);

  // Follow VS Code body theme class (vscode-dark / vscode-light) when embedded
  useEffect(() => {
    if (hostMode !== 'vscode' || typeof MutationObserver === 'undefined') return;
    const syncVscodeTheme = () => {
      const cls = document.body.classList;
      if (cls.contains('vscode-light')) {
        useAppStore.getState().setTheme('light');
      } else if (cls.contains('vscode-dark') || cls.contains('vscode-high-contrast')) {
        useAppStore.getState().setTheme('dark');
      }
    };
    syncVscodeTheme();
    const mo = new MutationObserver(syncVscodeTheme);
    mo.observe(document.body, { attributes: true, attributeFilter: ['class'] });
    return () => mo.disconnect();
  }, [hostMode]);

  // Responsive <900px compact mode detection (for narrow VS Code split panes)
  useEffect(() => {
    if (compactProp !== undefined) {
      useAppStore.getState().setRuntimePatch({ compactMode: compactProp });
      return;
    }
    const el = rootRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const update = () => {
      const isCompact = el.clientWidth > 0 && el.clientWidth < 900;
      if (useAppStore.getState().compactMode !== isCompact) {
        useAppStore.getState().setRuntimePatch({ compactMode: isCompact });
      }
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, [compactProp]);

  // Initialize hostBridge, controller & dual-mode WebMCP
  useEffect(() => {
    const effectiveBridge: PlotterHostBridge =
      hostBridge ?? { hostMode, ...(effectiveSinglePanel ? { singlePanel: effectiveSinglePanel } : {}) };
    const disposeBridge = appController.setHostBridge(effectiveBridge);
    appController.init().catch(console.error);
    const mcpHandle = initDualModeWebMcp();
    return () => {
      mcpHandle.dispose();
      disposeBridge();
    };
  }, [hostMode, hostBridge, effectiveSinglePanel]);

  const dockedIds = dockOrder.filter((id) => panels[id]?.visible && panels[id]?.mode === 'docked');
  const floatingIds = (Object.keys(panels) as PanelId[]).filter(
    (id) => panels[id]?.visible && panels[id]?.mode === 'floating'
  );

  const renderAdaptiveDockedGrid = () => {
    const count = dockedIds.length;

    if (count === 0) {
      if (floatingIds.length > 0) {
        return (
          <div className="h-full w-full rounded-2xl border border-dashed border-[var(--border-card)]" />
        );
      }
      return (
        <div className="h-full w-full instrument-card flex flex-col items-center justify-center gap-3 p-6 text-center">
          <p className="text-sm font-semibold text-[var(--text-primary)]">
            {t.windows.allHiddenTitle}
          </p>
          <p className="text-xs text-[var(--text-muted)] max-w-md">{t.windows.allHiddenHint}</p>
          <button
            onClick={resetWorkspaceLayout}
            className="mt-1 h-8 px-4 rounded-lg bg-teal-400 hover:bg-teal-300 text-slate-950 text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer"
          >
            <LayoutGrid className="w-3.5 h-3.5" />
            <span>{t.windows.resetLayout}</span>
          </button>
        </div>
      );
    }

    if (count === 1) {
      return <div className="h-full w-full flex">{renderPanelById(dockedIds[0])}</div>;
    }

    // 窄分屏紧凑模式：垂直堆叠避免横向挤压
    if (compactMode) {
      return (
        <PanelGroup direction="vertical" key={`dock-compact-${dockedIds.join('-')}`}>
          {dockedIds.map((id, idx) => (
            <React.Fragment key={id}>
              {idx > 0 && <RowHandle />}
              <Panel defaultSize={100 / dockedIds.length} minSize={14} className="flex">
                {renderPanelById(id)}
              </Panel>
            </React.Fragment>
          ))}
        </PanelGroup>
      );
    }

    // 经典侧栏优先布局：sidebar 居于 dockedIds[0] 时保留窄左栏，右侧自适应多行多列
    const sidebarIdx = dockedIds.indexOf('sidebar');
    if (sidebarIdx === 0 && count >= 2) {
      const rest = dockedIds.slice(1);
      if (rest.length === 1) {
        return (
          <PanelGroup direction="horizontal" key={`dock-s2-${dockedIds.join('-')}`}>
            <Panel defaultSize={23} minSize={16} maxSize={36} className="flex">
              {renderPanelById('sidebar')}
            </Panel>
            <ColHandle />
            <Panel defaultSize={77} minSize={25} className="flex">
              {renderPanelById(rest[0])}
            </Panel>
          </PanelGroup>
        );
      }
      if (rest.length === 3) {
        const [second, third, fourth] = rest;
        return (
          <PanelGroup direction="horizontal" key={`dock-s4-${dockedIds.join('-')}`}>
            <Panel defaultSize={21} minSize={16} maxSize={36} className="flex">
              {renderPanelById('sidebar')}
            </Panel>
            <ColHandle />
            <Panel defaultSize={79} minSize={45} className="flex">
              <PanelGroup direction="vertical">
                <Panel defaultSize={60} minSize={25} className="flex">
                  {renderPanelById(second)}
                </Panel>
                <RowHandle />
                <Panel defaultSize={40} minSize={20} className="flex">
                  <PanelGroup direction="horizontal">
                    <Panel defaultSize={58} minSize={25} className="flex">
                      {renderPanelById(third)}
                    </Panel>
                    <ColHandle />
                    <Panel defaultSize={42} minSize={22} className="flex">
                      {renderPanelById(fourth)}
                    </Panel>
                  </PanelGroup>
                </Panel>
              </PanelGroup>
            </Panel>
          </PanelGroup>
        );
      }
      return (
        <PanelGroup direction="horizontal" key={`dock-sn-${dockedIds.join('-')}`}>
          <Panel defaultSize={20} minSize={15} maxSize={34} className="flex">
            {renderPanelById('sidebar')}
          </Panel>
          <ColHandle />
          <Panel defaultSize={80} minSize={45} className="flex">
            {renderPanelRows(rest, 'dock-rest')}
          </Panel>
        </PanelGroup>
      );
    }

    // 通用多面板（含 5/6/7 个面板）自适应分栏
    return renderPanelRows(dockedIds, 'dock-all');
  };

  if (effectiveSinglePanel) {
    return (
      <SinglePanelProvider panelId={effectiveSinglePanel}>
        <div
          ref={rootRef}
          data-host-mode={hostMode}
          data-single-panel={effectiveSinglePanel}
          data-compact={compactMode ? 'true' : 'false'}
          className="h-screen w-screen overflow-hidden flex flex-col p-0 gap-0 bg-[var(--bg-canvas)] text-[var(--text-primary)] relative"
        >
          {pendingPermissionPrompt.needed && (
            <div className="shrink-0 flex items-center justify-between gap-2 px-2.5 py-1.5 bg-amber-500/15 border-b border-amber-500/35 text-[11px]">
              <div className="flex items-center gap-1.5 text-amber-500 dark:text-amber-300 font-medium min-w-0">
                <ShieldAlert className="w-3.5 h-3.5 shrink-0" />
                <span className="truncate">{pendingPermissionPrompt.message}</span>
              </div>
              <button
                onClick={() => appController.connect()}
                className="px-2.5 py-0.5 rounded-md bg-amber-500 hover:bg-amber-400 text-slate-950 font-semibold cursor-pointer transition-colors whitespace-nowrap shrink-0"
              >
                {t.sidebar.connect}
              </button>
            </div>
          )}

          <div className="flex-1 min-h-0 w-full flex overflow-hidden">
            {renderPanelById(effectiveSinglePanel)}
          </div>

          <SymbolCommandModal />
          <Toaster theme={theme} position="bottom-right" richColors closeButton />
        </div>
      </SinglePanelProvider>
    );
  }

  return (
    <div
      ref={rootRef}
      data-host-mode={hostMode}
      data-compact={compactMode ? 'true' : 'false'}
      className="h-screen w-screen overflow-hidden flex flex-col p-2 gap-2 bg-[var(--bg-canvas)] text-[var(--text-primary)] relative"
    >
      <TopHeader />

      {pendingPermissionPrompt.needed && (
        <div className="shrink-0 flex items-center justify-between gap-3 px-4 py-2 rounded-xl bg-amber-500/15 border border-amber-500/35 text-xs">
          <div className="flex items-center gap-2 text-amber-500 dark:text-amber-300 font-medium">
            <ShieldAlert className="w-4 h-4 shrink-0" />
            <span>{pendingPermissionPrompt.message}</span>
          </div>
          <button
            onClick={() => appController.connect()}
            className="px-3 py-1 rounded-lg bg-amber-500 hover:bg-amber-400 text-slate-950 font-semibold cursor-pointer transition-colors"
          >
            {t.sidebar.connect}
          </button>
        </div>
      )}

      {/* Adaptive Docked Workspace Grid */}
      <div className="flex-1 min-h-0 w-full relative">{renderAdaptiveDockedGrid()}</div>

      {/* Free-Floating Draggable & Resizable Sub-Windows */}
      {floatingIds.map((id) => renderPanelById(id))}

      <SymbolCommandModal />
      <Toaster theme={theme} position="bottom-right" richColors closeButton />
    </div>
  );
};
