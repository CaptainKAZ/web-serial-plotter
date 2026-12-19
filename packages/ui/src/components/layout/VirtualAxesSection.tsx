import React, { useEffect, useRef, useState } from 'react';
import { ChevronDown, ChevronRight, Plus, RefreshCw, Trash2, Sigma } from 'lucide-react';
import { validateVirtualExpression } from '../../adapters/mathCompat';
import { appController } from '../../controller';
import { useAppStore, useT } from '../../store/useAppStore';

export const VirtualAxesSection: React.FC = () => {
  const t = useT();
  const virtualChannels = useAppStore((s) => s.virtualChannels);
  const channels = useAppStore((s) => s.channels);
  const addVirtualChannel = useAppStore((s) => s.addVirtualChannel);
  const updateVirtualChannel = useAppStore((s) => s.updateVirtualChannel);
  const removeVirtualChannel = useAppStore((s) => s.removeVirtualChannel);

  const [open, setOpen] = useState(false);
  const [liveErrors, setLiveErrors] = useState<Record<string, string | null>>({});
  const debounceRefs = useRef<Record<string, ReturnType<typeof setTimeout>>>({});

  useEffect(() => {
    const timers = debounceRefs.current;
    return () => {
      for (const k of Object.keys(timers)) {
        clearTimeout(timers[k]);
      }
    };
  }, []);

  const physCount = Math.max(
    appController.getPhysicalChannelCount(),
    Math.max(0, channels.length - virtualChannels.filter((v) => v.enabled && !v.error).length)
  );
  const slotMap = appController.getVirtualChannelSlotMap();

  const handleExprChange = (id: string, nextExpr: string) => {
    // <1ms 即时语法校验
    const err = validateVirtualExpression(nextExpr);
    setLiveErrors((prev) => ({ ...prev, [id]: err }));
    updateVirtualChannel(id, { expression: nextExpr, error: err });

    if (debounceRefs.current[id]) clearTimeout(debounceRefs.current[id]);
    debounceRefs.current[id] = setTimeout(() => {
      appController.compileVirtualChannels({ recomputeHistory: true });
    }, 300);
  };

  const commitRecompute = (id: string) => {
    if (debounceRefs.current[id]) {
      clearTimeout(debounceRefs.current[id]);
      delete debounceRefs.current[id];
    }
    appController.compileVirtualChannels({ recomputeHistory: true });
  };

  const handleToggleEnabled = (id: string, nextEnabled: boolean) => {
    updateVirtualChannel(id, { enabled: nextEnabled });
    setTimeout(() => appController.compileVirtualChannels({ recomputeHistory: true }), 0);
  };

  const handleDelete = (id: string) => {
    if (debounceRefs.current[id]) {
      clearTimeout(debounceRefs.current[id]);
      delete debounceRefs.current[id];
    }
    removeVirtualChannel(id);
    setTimeout(() => appController.compileVirtualChannels({ recomputeHistory: true }), 0);
  };

  const handleAdd = () => {
    setOpen(true);
    addVirtualChannel({
      name: `MATH${virtualChannels.length + 1}`,
      expression: 'ch1 + ch2',
      enabled: true,
    });
    setTimeout(() => appController.compileVirtualChannels({ recomputeHistory: true }), 0);
  };

  return (
    <section className="pt-2 border-t border-[var(--border-card)] space-y-2">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="w-full min-w-0 flex items-center justify-between gap-1 text-xs font-semibold text-[var(--text-primary)] hover:text-[var(--accent-teal)] transition-colors cursor-pointer whitespace-nowrap"
      >
        <span className="flex items-center gap-1.5">
          {open ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}
          <Sigma className="w-3.5 h-3.5 text-[var(--accent-teal)]" />
          <span>{t.virtual.sectionTitle}</span>
        </span>
        <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-[var(--bg-inset)] border border-[var(--border-card)] text-[var(--text-muted)]">
          {virtualChannels.length}
        </span>
      </button>

      {open && (
        <div className="space-y-2">
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={handleAdd}
              className="flex-1 min-w-0 inst-pill inst-pill-active justify-center h-7 whitespace-nowrap truncate"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>{t.virtual.addBtn}</span>
            </button>
            {virtualChannels.length > 0 && (
              <button
                type="button"
                onClick={() => appController.compileVirtualChannels({ recomputeHistory: true })}
                title={t.virtual.recomputeBtn}
                className="inst-pill h-7 px-2"
              >
                <RefreshCw className="w-3 h-3" />
              </button>
            )}
          </div>

          {virtualChannels.length === 0 ? (
            <p className="text-[11px] text-[var(--text-muted)] px-2 py-2 rounded-lg bg-[var(--bg-inset)] border border-dashed border-[var(--border-card)] leading-relaxed">
              {t.virtual.emptyHint}
            </p>
          ) : (
            <div className="space-y-2">
              {virtualChannels.map((vc, idx) => {
                const errText = liveErrors[vc.id] !== undefined ? liveErrors[vc.id] : vc.error;
                const mappedIdx = slotMap.get(vc.id) ?? physCount + idx;
                const chLabel = `CH${mappedIdx + 1}`;
                return (
                  <div
                    key={vc.id}
                    className={`p-2 rounded-xl border bg-[var(--bg-inset)] space-y-1.5 ${
                      errText ? 'border-rose-500/50' : 'border-[var(--border-card)]'
                    }`}
                  >
                    <div className="flex items-center gap-1.5">
                      <input
                        type="checkbox"
                        checked={vc.enabled}
                        title={t.virtual.enableTitle}
                        onChange={(e) => handleToggleEnabled(vc.id, e.target.checked)}
                        className="accent-teal-400 shrink-0 cursor-pointer"
                      />
                      <span
                        className="w-2 h-2 rounded-full shrink-0"
                        style={{ backgroundColor: vc.color }}
                      />
                      <input
                        type="text"
                        value={vc.name}
                        placeholder={t.virtual.namePlaceholder}
                        onChange={(e) => updateVirtualChannel(vc.id, { name: e.target.value })}
                        onBlur={() => commitRecompute(vc.id)}
                        className="inst-input h-6 flex-1 min-w-0 px-1.5 text-[11px] font-mono font-semibold"
                      />
                      <button
                        type="button"
                        onClick={() => handleDelete(vc.id)}
                        title={t.virtual.deleteTitle}
                        className="text-[var(--text-muted)] hover:text-rose-400 p-0.5 cursor-pointer shrink-0"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>

                    <input
                      type="text"
                      value={vc.expression}
                      placeholder={t.virtual.exprPlaceholder}
                      onChange={(e) => handleExprChange(vc.id, e.target.value)}
                      onBlur={() => commitRecompute(vc.id)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') commitRecompute(vc.id);
                      }}
                      className={`inst-input h-6 w-full px-2 text-[11px] font-mono ${
                        errText ? 'border-rose-500/70 focus:border-rose-400' : ''
                      }`}
                    />

                    {errText ? (
                      <p className="text-[10px] text-rose-400 leading-tight break-words">{errText}</p>
                    ) : (
                      <div className="flex items-center justify-between text-[10px] font-mono">
                        <span
                          className="px-1.5 py-0.5 rounded bg-[var(--bg-card)] border border-[var(--border-card)] text-[var(--accent-teal)] truncate max-w-full"
                          title={`${chLabel} = ${vc.expression}`}
                        >
                          {chLabel} = {vc.expression}
                        </span>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}
    </section>
  );
};
