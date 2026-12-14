import React, { useEffect, useMemo, useState } from 'react';
import { Check, Plus, Search, X } from 'lucide-react';
import { appController } from '../../core/controller';
import { filterElfSymbols } from '../../core/elf/elfService';
import { useAppStore, useT } from '../../store/useAppStore';

export const SymbolCommandModal: React.FC = () => {
  const t = useT();
  const open = useAppStore((s) => s.commandPaletteOpen);
  const setOpen = useAppStore((s) => s.setCommandPaletteOpen);
  const elfSymbols = useAppStore((s) => s.elfSymbols);
  const monitoredSlots = useAppStore((s) => s.monitoredSlots);

  const [query, setQuery] = useState('');
  const [useRegex, setUseRegex] = useState(false);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setOpen(!useAppStore.getState().commandPaletteOpen);
      } else if (e.key === 'Escape' && useAppStore.getState().commandPaletteOpen) {
        setOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [setOpen]);

  const matches = useMemo(
    () =>
      open
        ? filterElfSymbols(elfSymbols, {
            query,
            limit: 120,
            onlyMonitorable: true,
            useRegex,
          })
        : [],
    [open, elfSymbols, query, useRegex]
  );

  if (!open) return null;

  return (
    <div
      onClick={() => setOpen(false)}
      className="fixed inset-0 z-50 flex items-start justify-center pt-16 bg-black/60 backdrop-blur-xs"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-xl rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-panel)] shadow-2xl overflow-hidden"
      >
        <div className="px-3.5 py-2.5 flex items-center gap-2 border-b border-[var(--border-subtle)]">
          <Search className="w-4 h-4 text-teal-400" />
          <input
            autoFocus
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t.ares.searchPlaceholder}
            className="flex-1 bg-transparent text-sm focus:outline-none text-[var(--text-primary)]"
          />
          <button
            onClick={() => setUseRegex(!useRegex)}
            className={`px-2 py-0.5 rounded text-[11px] font-mono border cursor-pointer ${
              useRegex
                ? 'border-orange-500/50 bg-orange-500/15 text-orange-400'
                : 'border-[var(--border-subtle)] text-[var(--text-muted)]'
            }`}
          >
            /.* /
          </button>
          <button
            onClick={() => setOpen(false)}
            className="p-1 text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="max-h-96 overflow-y-auto divide-y divide-[var(--border-subtle)]">
          {elfSymbols.length === 0 ? (
            <div className="p-8 text-center text-xs text-[var(--text-muted)]">
              {t.ares.dropElfTitle}
            </div>
          ) : matches.length === 0 ? (
            <div className="p-8 text-center text-xs text-[var(--text-muted)]">
              No matching symbols
            </div>
          ) : (
            matches.map((sym) => {
              const alreadyAdded = monitoredSlots.some(
                (s) => s.symbol.address === sym.address && s.symbol.name === sym.name
              );
              return (
                <button
                  key={`${sym.name}_${sym.address}`}
                  onClick={() => appController.addMonitoredSymbol(sym)}
                  className="w-full px-4 py-2 flex items-center justify-between hover:bg-teal-500/10 text-left cursor-pointer"
                >
                  <div className="min-w-0 pr-3">
                    <div className="text-xs font-mono font-semibold text-[var(--text-primary)] truncate">
                      {sym.name}
                    </div>
                    <div className="text-[11px] font-mono text-[var(--text-muted)]">
                      {sym.addressHex} · {sym.type_name} ({sym.size}B)
                      {sym.disambiguationLabel ? ` · ${sym.disambiguationLabel}` : ''}
                    </div>
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    <span className="px-2 py-0.5 rounded text-[11px] font-mono bg-teal-500/15 text-teal-400">
                      {sym.displayType}
                    </span>
                    {alreadyAdded ? (
                      <Check className="w-4 h-4 text-emerald-400" />
                    ) : (
                      <Plus className="w-4 h-4 text-[var(--text-secondary)]" />
                    )}
                  </div>
                </button>
              );
            })
          )}
        </div>
      </div>
    </div>
  );
};
