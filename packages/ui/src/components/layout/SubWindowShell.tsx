import React, { useRef, useState } from 'react';
import {
  ArrowLeftRight,
  GripVertical,
  Maximize2,
  Minimize2,
  PanelTop,
  PictureInPicture2,
  X,
} from 'lucide-react';
import { useSinglePanel } from '../../context/SinglePanelContext';
import { type PanelId, useAppStore, useT } from '../../store/useAppStore';

export interface SubWindowShellProps {
  panelId: PanelId;
  title: string;
  accentColor?: 'teal' | 'orange';
  headerCenter?: React.ReactNode;
  headerActions?: React.ReactNode;
  children: React.ReactNode;
}

export const SubWindowShell: React.FC<SubWindowShellProps> = ({
  panelId,
  title,
  accentColor = 'teal',
  headerCenter,
  headerActions,
  children,
}) => {
  const t = useT();
  const { isSinglePanel } = useSinglePanel();
  const panelCfg = useAppStore((s) => s.panels[panelId]);
  const maximizedPanelId = useAppStore((s) => s.maximizedPanelId);
  const draggingDockedId = useAppStore((s) => s.draggingDockedPanelId);

  const setPanelVisible = useAppStore((s) => s.setPanelVisible);
  const togglePanelFloat = useAppStore((s) => s.togglePanelFloat);
  const togglePanelMaximize = useAppStore((s) => s.togglePanelMaximize);
  const updatePanelFloatingRect = useAppStore((s) => s.updatePanelFloatingRect);
  const bringPanelToFront = useAppStore((s) => s.bringPanelToFront);
  const swapDockedPanels = useAppStore((s) => s.swapDockedPanels);
  const setDraggingDockedPanelId = useAppStore((s) => s.setDraggingDockedPanelId);

  const isFloating = panelCfg.mode === 'floating';
  const isMaximized = maximizedPanelId === panelId;
  const [isDropTarget, setIsDropTarget] = useState(false);

  const dragFloatRef = useRef<{
    active: boolean;
    startX: number;
    startY: number;
    origX: number;
    origY: number;
  } | null>(null);

  const resizeFloatRef = useRef<{
    active: boolean;
    startX: number;
    startY: number;
    origW: number;
    origH: number;
  } | null>(null);

  // Floating title-bar pointer drag
  const handleTitlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!isFloating || isMaximized) return;
    if ((e.target as HTMLElement).closest('button, select, input')) return;
    bringPanelToFront(panelId);
    dragFloatRef.current = {
      active: true,
      startX: e.clientX,
      startY: e.clientY,
      origX: panelCfg.floatingRect.x,
      origY: panelCfg.floatingRect.y,
    };
    e.currentTarget.setPointerCapture(e.pointerId);
  };

  const handleTitlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const d = dragFloatRef.current;
    if (!d || !d.active) return;
    const maxW = window.innerWidth;
    const maxH = window.innerHeight;
    const nextX = Math.max(
      8,
      Math.min(maxW - 120, d.origX + (e.clientX - d.startX))
    );
    const nextY = Math.max(
      56,
      Math.min(maxH - 48, d.origY + (e.clientY - d.startY))
    );
    updatePanelFloatingRect(panelId, { x: nextX, y: nextY });
  };

  const handleTitlePointerUp = () => {
    dragFloatRef.current = null;
  };

  // Floating corner resize
  const handleResizePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    e.stopPropagation();
    bringPanelToFront(panelId);
    resizeFloatRef.current = {
      active: true,
      startX: e.clientX,
      startY: e.clientY,
      origW: panelCfg.floatingRect.width,
      origH: panelCfg.floatingRect.height,
    };
    e.currentTarget.setPointerCapture(e.pointerId);
  };

  const handleResizePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const r = resizeFloatRef.current;
    if (!r || !r.active) return;
    const nextW = Math.max(260, Math.min(window.innerWidth - 24, r.origW + (e.clientX - r.startX)));
    const nextH = Math.max(200, Math.min(window.innerHeight - 72, r.origH + (e.clientY - r.startY)));
    updatePanelFloatingRect(panelId, { width: nextW, height: nextH });
  };

  const handleResizePointerUp = () => {
    resizeFloatRef.current = null;
  };

  // Docked drag-to-swap handlers
  const canDockedSwap = !isFloating && !isMaximized;

  if (isSinglePanel) {
    const showCompactHeader = panelId !== 'sidebar' || Boolean(headerCenter) || Boolean(headerActions);
    return (
      <div
        data-single-panel-shell={panelId}
        className="h-full w-full flex flex-col relative overflow-hidden bg-[var(--bg-card)]"
      >
        {showCompactHeader && (
          <div className="flex items-center justify-between gap-1.5 px-2 h-8 border-b border-[var(--border-card)] bg-[var(--bg-card-header)] shrink-0 select-none">
            <div className="flex-1 min-w-0 flex items-center gap-1.5 overflow-x-auto no-scrollbar">
              {headerCenter}
            </div>
            <div className="flex items-center gap-1 shrink-0">
              {headerActions}
            </div>
          </div>
        )}
        <div className="flex-1 min-h-0 w-full flex flex-col overflow-hidden">{children}</div>
      </div>
    );
  }

  const containerStyle: React.CSSProperties | undefined = isMaximized
    ? {
        position: 'fixed',
        top: 60,
        left: 8,
        right: 8,
        bottom: 8,
        zIndex: 80,
      }
    : isFloating
      ? {
          position: 'fixed',
          left: panelCfg.floatingRect.x,
          top: panelCfg.floatingRect.y,
          width: panelCfg.floatingRect.width,
          height: panelCfg.floatingRect.height,
          zIndex: panelCfg.floatingRect.zIndex,
        }
      : undefined;

  return (
    <div
      style={containerStyle}
      onMouseDown={() => {
        if (isFloating && !isMaximized) bringPanelToFront(panelId);
      }}
      onDragOver={(e) => {
        if (canDockedSwap && draggingDockedId && draggingDockedId !== panelId) {
          e.preventDefault();
          e.dataTransfer.dropEffect = 'move';
          if (!isDropTarget) setIsDropTarget(true);
        }
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
          setIsDropTarget(false);
        }
      }}
      onDrop={(e) => {
        e.preventDefault();
        setIsDropTarget(false);
        const src = (e.dataTransfer.getData('text/ares-panel-id') || draggingDockedId) as PanelId;
        if (canDockedSwap && src && src !== panelId) {
          swapDockedPanels(src, panelId);
        }
      }}
      className={`instrument-card flex flex-col relative transition-shadow ${
        isMaximized || isFloating
          ? 'shadow-[0_24px_64px_rgba(0,0,0,0.65)] ring-1 ring-teal-400/25'
          : 'h-full w-full'
      } ${draggingDockedId === panelId ? 'opacity-55 scale-[0.99]' : ''}`}
    >
      {/* Unified Draggable Window Title Bar */}
      <div
        onPointerDown={handleTitlePointerDown}
        onPointerMove={handleTitlePointerMove}
        onPointerUp={handleTitlePointerUp}
        onDoubleClick={() => togglePanelMaximize(panelId)}
        className={`instrument-header gap-2 select-none ${
          isFloating && !isMaximized ? 'cursor-grab active:cursor-grabbing' : ''
        }`}
      >
        {/* Left: Drag Handle + Title + Center Slot */}
        <div className="flex-1 min-w-0 flex items-center gap-1.5 overflow-x-auto no-scrollbar">
          <div
            draggable={canDockedSwap}
            onDragStart={(e) => {
              if (!canDockedSwap) return;
              e.dataTransfer.setData('text/ares-panel-id', panelId);
              e.dataTransfer.effectAllowed = 'move';
              setDraggingDockedPanelId(panelId);
            }}
            onDragEnd={() => {
              setDraggingDockedPanelId(null);
              setIsDropTarget(false);
            }}
            title={canDockedSwap ? '拖拽与其他停靠窗口互换位置 / Drag to swap' : undefined}
            className={`inline-flex items-center gap-1.5 shrink-0 ${
              canDockedSwap ? 'cursor-grab active:cursor-grabbing' : ''
            }`}
          >
            <GripVertical className="w-3.5 h-3.5 text-[var(--text-muted)] hover:text-[var(--text-primary)] transition-colors" />
            <span
              className={`w-1.5 h-1.5 rounded-full ${
                accentColor === 'orange' ? 'bg-orange-400' : 'bg-teal-400'
              }`}
            />
            <span className="text-xs font-semibold tracking-tight whitespace-nowrap text-[var(--text-primary)]">
              {title}
            </span>
          </div>

          {headerCenter}
        </div>

        {/* Right: Custom Module Actions + Window Chrome Controls */}
        <div className="flex items-center gap-1 shrink-0">
          {headerActions}

          {headerActions && <div className="h-3.5 w-px bg-[var(--border-control)] mx-0.5" />}

          {/* Float / Dock Toggle */}
          <button
            type="button"
            onClick={() => togglePanelFloat(panelId)}
            title={isFloating ? t.windows.dockWindow : t.windows.floatWindow}
            className={`w-6 h-6 rounded-md inline-flex items-center justify-center transition-colors cursor-pointer ${
              isFloating
                ? 'bg-teal-400/15 text-[var(--accent-teal)] border border-teal-400/35'
                : 'text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)]'
            }`}
          >
            {isFloating ? (
              <PanelTop className="w-3.5 h-3.5" />
            ) : (
              <PictureInPicture2 className="w-3.5 h-3.5" />
            )}
          </button>

          {/* Maximize / Restore */}
          <button
            type="button"
            onClick={() => togglePanelMaximize(panelId)}
            title={isMaximized ? t.windows.restore : t.windows.maximize}
            className={`w-6 h-6 rounded-md inline-flex items-center justify-center transition-colors cursor-pointer ${
              isMaximized
                ? 'bg-orange-400/15 text-[var(--accent-orange)]'
                : 'text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)]'
            }`}
          >
            {isMaximized ? (
              <Minimize2 className="w-3.5 h-3.5" />
            ) : (
              <Maximize2 className="w-3.5 h-3.5" />
            )}
          </button>

          {/* Hide / Close Sub-Window */}
          <button
            type="button"
            onClick={() => setPanelVisible(panelId, false)}
            title={t.windows.closeWindow}
            className="w-6 h-6 rounded-md inline-flex items-center justify-center text-[var(--text-muted)] hover:text-rose-400 hover:bg-rose-500/15 transition-colors cursor-pointer"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {/* Module Content Body */}
      <div className="flex-1 min-h-0 w-full flex flex-col overflow-hidden">{children}</div>

      {/* Drop-to-Swap Frosted Highlight Overlay */}
      {isDropTarget && canDockedSwap && (
        <div className="absolute inset-0 z-40 rounded-[14px] bg-teal-400/12 backdrop-blur-[2px] border-2 border-teal-400 flex items-center justify-center pointer-events-none">
          <div className="flex items-center gap-2 px-3.5 py-2 rounded-xl bg-slate-950/85 text-teal-300 text-xs font-semibold shadow-xl border border-teal-400/40">
            <ArrowLeftRight className="w-4 h-4" />
            <span>{t.windows.swapHint}</span>
          </div>
        </div>
      )}

      {/* Floating Window Corner Resize Grip */}
      {isFloating && !isMaximized && (
        <div
          onPointerDown={handleResizePointerDown}
          onPointerMove={handleResizePointerMove}
          onPointerUp={handleResizePointerUp}
          className="absolute right-0 bottom-0 w-4 h-4 cursor-nwse-resize z-30 flex items-end justify-end p-1 group"
        >
          <svg
            width="8"
            height="8"
            viewBox="0 0 8 8"
            className="text-[var(--text-muted)] group-hover:text-[var(--accent-teal)]"
          >
            <path
              d="M7 1L1 7M7 4.5L4.5 7"
              stroke="currentColor"
              strokeWidth="1.4"
              strokeLinecap="round"
            />
          </svg>
        </div>
      )}
    </div>
  );
};
