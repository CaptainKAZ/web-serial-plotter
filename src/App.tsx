import React, { useEffect } from 'react';
import { Panel, PanelGroup, PanelResizeHandle } from 'react-resizable-panels';
import { Toaster } from 'sonner';
import { LayoutGrid, ShieldAlert } from 'lucide-react';
import { appController } from './core/controller';
import { TopHeader } from './components/layout/TopHeader';
import { ControlSidebar } from './components/layout/ControlSidebar';
import { WaveformScope } from './components/plot/WaveformScope';
import { StreamTerminal } from './components/terminal/StreamTerminal';
import { QuaternionAttitudeView } from './components/quaternion/QuaternionAttitudeView';
import { SymbolCommandModal } from './components/aresplot/SymbolCommandModal';
import { initDualModeWebMcp } from './mcp';
import { type PanelId, useAppStore, useT } from './store/useAppStore';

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

export const App: React.FC = () => {
  const t = useT();
  const theme = useAppStore((s) => s.theme);
  const panels = useAppStore((s) => s.panels);
  const dockOrder = useAppStore((s) => s.dockOrder);
  const pendingPermissionPrompt = useAppStore((s) => s.pendingPermissionPrompt);
  const resetWorkspaceLayout = useAppStore((s) => s.resetWorkspaceLayout);

  useEffect(() => {
    const root = document.documentElement;
    if (theme === 'dark') {
      root.classList.add('dark');
    } else {
      root.classList.remove('dark');
    }
  }, [theme]);

  useEffect(() => {
    appController.init().catch(console.error);
    const mcpHandle = initDualModeWebMcp();
    return () => {
      mcpHandle.dispose();
    };
  }, []);

  const dockedIds = dockOrder.filter((id) => panels[id]?.visible && panels[id]?.mode === 'docked');
  const floatingIds = (Object.keys(panels) as PanelId[]).filter(
    (id) => panels[id]?.visible && panels[id]?.mode === 'floating'
  );

  const renderAdaptiveDockedGrid = () => {
    const count = dockedIds.length;

    if (count === 0) {
      if (floatingIds.length > 0) {
        return <div className="h-full w-full rounded-2xl border border-dashed border-[var(--border-card)]" />;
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

    if (count === 2) {
      const [first, second] = dockedIds;
      const firstIsNarrow = first === 'sidebar';
      return (
        <PanelGroup direction="horizontal" key={`dock-2-${dockedIds.join('-')}`}>
          <Panel defaultSize={firstIsNarrow ? 23 : 50} minSize={16} className="flex">
            {renderPanelById(first)}
          </Panel>
          <ColHandle />
          <Panel defaultSize={firstIsNarrow ? 77 : 50} minSize={25} className="flex">
            {renderPanelById(second)}
          </Panel>
        </PanelGroup>
      );
    }

    if (count === 3) {
      const [first, second, third] = dockedIds;
      if (first === 'sidebar') {
        return (
          <PanelGroup direction="horizontal" key={`dock-3s-${dockedIds.join('-')}`}>
            <Panel defaultSize={22} minSize={16} maxSize={36} className="flex">
              {renderPanelById(first)}
            </Panel>
            <ColHandle />
            <Panel defaultSize={78} minSize={45} className="flex">
              <PanelGroup direction="vertical">
                <Panel defaultSize={58} minSize={24} className="flex">
                  {renderPanelById(second)}
                </Panel>
                <RowHandle />
                <Panel defaultSize={42} minSize={20} className="flex">
                  {renderPanelById(third)}
                </Panel>
              </PanelGroup>
            </Panel>
          </PanelGroup>
        );
      }
      return (
        <PanelGroup direction="vertical" key={`dock-3v-${dockedIds.join('-')}`}>
          <Panel defaultSize={58} minSize={24} className="flex">
            {renderPanelById(first)}
          </Panel>
          <RowHandle />
          <Panel defaultSize={42} minSize={20} className="flex">
            <PanelGroup direction="horizontal">
              <Panel defaultSize={56} minSize={22} className="flex">
                {renderPanelById(second)}
              </Panel>
              <ColHandle />
              <Panel defaultSize={44} minSize={22} className="flex">
                {renderPanelById(third)}
              </Panel>
            </PanelGroup>
          </Panel>
        </PanelGroup>
      );
    }

    // All 4 docked slots active: Slot 0 (Left Column) + Slot 1 (Top-Right Main) + Slot 2 & 3 (Bottom-Right Split)
    const [s0, s1, s2, s3] = dockedIds;
    return (
      <PanelGroup direction="horizontal" key={`dock-4-${dockedIds.join('-')}`}>
        <Panel defaultSize={s0 === 'sidebar' ? 22 : 28} minSize={16} maxSize={42} className="flex">
          {renderPanelById(s0)}
        </Panel>
        <ColHandle />
        <Panel defaultSize={s0 === 'sidebar' ? 78 : 72} minSize={45} className="flex">
          <PanelGroup direction="vertical">
            <Panel defaultSize={58} minSize={25} className="flex">
              {renderPanelById(s1)}
            </Panel>
            <RowHandle />
            <Panel defaultSize={42} minSize={22} className="flex">
              <PanelGroup direction="horizontal">
                <Panel defaultSize={57} minSize={22} className="flex">
                  {renderPanelById(s2)}
                </Panel>
                <ColHandle />
                <Panel defaultSize={43} minSize={22} className="flex">
                  {renderPanelById(s3)}
                </Panel>
              </PanelGroup>
            </Panel>
          </PanelGroup>
        </Panel>
      </PanelGroup>
    );
  };

  return (
    <div className="h-screen w-screen flex flex-col overflow-hidden bg-[var(--bg-canvas)] text-[var(--text-primary)] p-2 gap-2">
      <TopHeader />

      {pendingPermissionPrompt.needed && (
        <div className="px-4 py-2 rounded-xl bg-amber-500/12 border border-amber-500/30 flex items-center justify-between text-xs shrink-0">
          <div className="flex items-center gap-2 text-amber-300">
            <ShieldAlert className="w-4 h-4 text-amber-400" />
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
