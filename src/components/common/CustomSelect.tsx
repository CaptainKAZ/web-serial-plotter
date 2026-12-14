import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import ReactDOM from 'react-dom';
import { Check, ChevronDown } from 'lucide-react';

export interface SelectOption<T extends string | number = string> {
  value: T;
  label: string;
}

export interface CustomSelectProps<T extends string | number = string> {
  value: T;
  options: ReadonlyArray<SelectOption<T>>;
  onChange: (value: T) => void;
  disabled?: boolean;
  size?: 'sm' | 'md';
  mono?: boolean;
  className?: string;
}

/**
 * Portal-backed custom dropdown select.
 * Eliminates all browser-native <select> double-arrows, line-wrapping overflow, and parent overflow clipping!
 */
export function CustomSelect<T extends string | number = string>({
  value,
  options,
  onChange,
  disabled = false,
  size = 'md',
  mono = false,
  className = '',
}: CustomSelectProps<T>): React.ReactElement {
  const [open, setOpen] = useState(false);
  const btnRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const [menuStyle, setMenuStyle] = useState<React.CSSProperties>({});

  const selected = options.find((o) => o.value === value) ?? options[0];

  useLayoutEffect(() => {
    if (!open || !btnRef.current) return;
    const updatePosition = () => {
      const btn = btnRef.current;
      if (!btn) return;
      const rect = btn.getBoundingClientRect();
      const viewportH = window.innerHeight;
      const viewportW = window.innerWidth;
      const estimatedMenuH = Math.min(260, options.length * 30 + 10);
      const openUpward = rect.bottom + estimatedMenuH + 8 > viewportH && rect.top > estimatedMenuH;

      const minWidth = Math.max(rect.width, 130);
      const left = Math.max(8, Math.min(rect.left, viewportW - minWidth - 8));

      setMenuStyle({
        position: 'fixed',
        left,
        minWidth,
        maxWidth: Math.min(320, viewportW - 16),
        ...(openUpward
          ? { bottom: viewportH - rect.top + 4 }
          : { top: rect.bottom + 4 }),
        zIndex: 9999,
      });
    };

    updatePosition();
    window.addEventListener('resize', updatePosition);
    window.addEventListener('scroll', updatePosition, true);
    return () => {
      window.removeEventListener('resize', updatePosition);
      window.removeEventListener('scroll', updatePosition, true);
    };
  }, [open, options.length]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (
        target &&
        !btnRef.current?.contains(target) &&
        !menuRef.current?.contains(target)
      ) {
        setOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  const heightCls = size === 'sm' ? 'h-[26px] text-[11px] px-2' : 'h-[30px] text-xs px-2.5';

  return (
    <>
      <button
        ref={btnRef}
        type="button"
        disabled={disabled}
        title={selected?.label}
        onClick={() => {
          if (!disabled) setOpen((v) => !v);
        }}
        className={`w-full ${heightCls} rounded-lg inline-flex items-center justify-between gap-1.5 bg-[var(--bg-input)] border border-[var(--border-control)] hover:border-slate-400/40 text-[var(--text-primary)] transition-colors cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed ${
          open ? '!border-teal-400/60 ring-2 ring-teal-400/15' : ''
        } ${mono ? 'font-mono' : ''} ${className}`}
      >
        <span className="truncate min-w-0 text-left flex-1">
          {selected ? selected.label : String(value)}
        </span>
        <ChevronDown
          className={`w-3.5 h-3.5 text-[var(--text-muted)] shrink-0 transition-transform duration-150 ${
            open ? 'rotate-180 text-[var(--accent-teal)]' : ''
          }`}
        />
      </button>

      {open &&
        typeof document !== 'undefined' &&
        ReactDOM.createPortal(
          <div
            ref={menuRef}
            style={menuStyle}
            className="p-1 rounded-xl bg-[var(--bg-card)] border border-[var(--border-control)] shadow-2xl max-h-64 overflow-y-auto select-none"
          >
            {options.map((opt) => {
              const isSel = opt.value === value;
              return (
                <button
                  key={String(opt.value)}
                  type="button"
                  onClick={() => {
                    onChange(opt.value);
                    setOpen(false);
                  }}
                  className={`w-full px-2.5 py-1.5 rounded-lg text-xs flex items-center justify-between gap-2 text-left transition-colors cursor-pointer ${
                    mono ? 'font-mono' : ''
                  } ${
                    isSel
                      ? 'bg-teal-400/12 text-[var(--accent-teal)] font-medium'
                      : 'text-[var(--text-primary)] hover:bg-[var(--bg-hover)]'
                  }`}
                >
                  <span className="truncate">{opt.label}</span>
                  {isSel && <Check className="w-3.5 h-3.5 shrink-0 text-[var(--accent-teal)]" />}
                </button>
              );
            })}
          </div>,
          document.body
        )}
    </>
  );
}
