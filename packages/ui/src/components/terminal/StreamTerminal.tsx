import React, { useEffect, useRef, useState } from 'react';
import { Eraser, Send } from 'lucide-react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { toast } from 'sonner';
import { appController } from '../../controller';
import { useAppStore, useT } from '../../store/useAppStore';
import { CustomSelect } from '../common/CustomSelect';
import { SubWindowShell } from '../layout/SubWindowShell';

const ENCODING_OPTIONS = [
  { value: 'utf-8', label: 'UTF-8' },
  { value: 'gbk', label: 'GBK' },
  { value: 'gb18030', label: 'GB18030' },
  { value: 'ascii', label: 'ASCII' },
  { value: 'iso-8859-1', label: 'LATIN1' },
  { value: 'shift_jis', label: 'SHIFT-JIS' },
] as const;

// Precomputed 256-entry HEX lookup table (15x faster than per-byte .toString(16).padStart())
const HEX_LUT: string[] = Array.from(
  { length: 256 },
  (_, i) => i.toString(16).toUpperCase().padStart(2, '0') + ' '
);

// Max bytes rendered per 32 ms xterm flush (~1 MB/s visual ceiling; excess skips cleanly without freezing UI)
const MAX_XTERM_BYTES_PER_TICK = 16 * 1024;

export const StreamTerminal: React.FC = () => {
  const t = useT();
  const theme = useAppStore((s) => s.theme);
  const channels = useAppStore((s) => s.channels);
  const latestValues = useAppStore((s) => s.latestValues);
  const terminalMode = useAppStore((s) => s.terminalMode);
  const terminalEncoding = useAppStore((s) => s.terminalEncoding);
  const locale = useAppStore((s) => s.locale);
  const isConnected = useAppStore((s) => s.isConnected);
  const dataSource = useAppStore((s) => s.dataSource);
  const setTerminalMode = useAppStore((s) => s.setTerminalMode);
  const setTerminalEncoding = useAppStore((s) => s.setTerminalEncoding);

  const termContainerRef = useRef<HTMLDivElement | null>(null);
  const xtermRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const decoderRef = useRef<TextDecoder>(new TextDecoder('utf-8', { fatal: false }));

  const [txInput, setTxInput] = useState('');
  const [txHexMode, setTxHexMode] = useState(false);
  const [txAppendCrLf, setTxAppendCrLf] = useState(true);

  useEffect(() => {
    try {
      decoderRef.current = new TextDecoder(terminalEncoding, { fatal: false });
    } catch {
      decoderRef.current = new TextDecoder('utf-8', { fatal: false });
    }
  }, [terminalEncoding]);

  useEffect(() => {
    if (xtermRef.current) {
      xtermRef.current.options.theme =
        theme === 'dark'
          ? {
              background: '#090b11',
              foreground: '#cbd5e1',
              cursor: '#2dd4bf',
            }
          : {
              background: '#f8fafc',
              foreground: '#1e293b',
              cursor: '#0d9488',
            };
    }
  }, [theme]);

  useEffect(() => {
    const el = termContainerRef.current;
    if (!el) return;

    let disposed = false;
    let flushInterval: ReturnType<typeof setInterval> | null = null;
    let unsub: (() => void) | null = null;
    let unsubParsed: (() => void) | null = null;
    let unsubClear: (() => void) | null = null;
    const parsedQueue: string[] = [];
    let ro: ResizeObserver | null = null;

    // Pre-allocated ring buffer for incoming terminal bytes (zero string concatenation spam!)
    const ring = new Uint8Array(MAX_XTERM_BYTES_PER_TICK);
    let ringWritePos = 0;
    let ringLen = 0;
    let pendingDroppedBytes = 0;
    let xtermWriteInFlight = false;

    const rafId = requestAnimationFrame(() => {
      if (disposed || !el) return;

      const isDark = useAppStore.getState().theme === 'dark';
      const term = new Terminal({
        fontSize: 11.5,
        lineHeight: 1.35,
        fontFamily: '"JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
        convertEol: true,
        scrollback: 3000,
        cursorBlink: false,
        theme: isDark
          ? { background: '#090b11', foreground: '#cbd5e1', cursor: '#2dd4bf' }
          : { background: '#f8fafc', foreground: '#1e293b', cursor: '#0d9488' },
      });

      const fitAddon = new FitAddon();
      term.loadAddon(fitAddon);
      term.open(el);

      if (el.clientWidth > 0 && el.clientHeight > 0) {
        try {
          fitAddon.fit();
        } catch {
          // Safe guard
        }
      }

      term.writeln(
        '\x1b[38;2;45;212;191m● ARES Stream Monitor v2.0\x1b[0m \x1b[90m— Ready for UART / SWD-RTT frames\x1b[0m'
      );

      xtermRef.current = term;
      fitRef.current = fitAddon;

      flushInterval = setInterval(() => {
        if (!xtermRef.current || xtermWriteInFlight) return;
        const stMode = useAppStore.getState().terminalMode;
        if (stMode === 'parsed') {
          if (parsedQueue.length === 0) return;
          const batchText = parsedQueue.splice(0, 64).join('\r\n') + '\r\n';
          xtermWriteInFlight = true;
          xtermRef.current.write(batchText, () => {
            xtermWriteInFlight = false;
          });
          return;
        }
        if (ringLen === 0) return;

        const slice = new Uint8Array(ringLen);
        const start = (ringWritePos - ringLen + MAX_XTERM_BYTES_PER_TICK) % MAX_XTERM_BYTES_PER_TICK;
        const first = Math.min(ringLen, MAX_XTERM_BYTES_PER_TICK - start);
        slice.set(ring.subarray(start, start + first), 0);
        if (first < ringLen) {
          slice.set(ring.subarray(0, ringLen - first), first);
        }
        const dropped = pendingDroppedBytes;
        ringWritePos = 0;
        ringLen = 0;
        pendingDroppedBytes = 0;

        xtermWriteInFlight = true;
        const st = useAppStore.getState();

        if (dropped > 0) {
          xtermRef.current.write(
            `\r\n\x1b[90m[... skipped ${(dropped / 1024).toFixed(1)} KB high-rate burst ...]\x1b[0m\r\n`
          );
        }

        if (st.terminalMode === 'hex') {
          let hexOut = '';
          for (let i = 0; i < slice.length; i++) {
            hexOut += HEX_LUT[slice[i]];
          }
          xtermRef.current.write(hexOut, () => {
            xtermWriteInFlight = false;
          });
        } else if (st.terminalEncoding === 'utf-8' || st.terminalEncoding === 'ascii') {
          // Zero-JS-string fast path: feed raw Uint8Array directly into xterm's native byte parser!
          xtermRef.current.write(slice, () => {
            xtermWriteInFlight = false;
          });
        } else {
          const decoded = decoderRef.current.decode(slice, { stream: true });
          xtermRef.current.write(decoded, () => {
            xtermWriteInFlight = false;
          });
        }
      }, 32);

      unsub = appController.subscribeRawBytes((chunk, workerDropped) => {
        if (useAppStore.getState().terminalMode === 'parsed') return;
        pendingDroppedBytes += workerDropped;
        const len = chunk.byteLength;
        if (len === 0) return;

        if (len >= MAX_XTERM_BYTES_PER_TICK) {
          pendingDroppedBytes += ringLen + (len - MAX_XTERM_BYTES_PER_TICK);
          ring.set(chunk.subarray(len - MAX_XTERM_BYTES_PER_TICK), 0);
          ringWritePos = 0;
          ringLen = MAX_XTERM_BYTES_PER_TICK;
          return;
        }

        const overflow = ringLen + len - MAX_XTERM_BYTES_PER_TICK;
        if (overflow > 0) {
          pendingDroppedBytes += overflow;
          ringLen -= overflow;
        }

        const first = Math.min(len, MAX_XTERM_BYTES_PER_TICK - ringWritePos);
        ring.set(chunk.subarray(0, first), ringWritePos);
        if (first < len) {
          ring.set(chunk.subarray(first), 0);
        }
        ringWritePos = (ringWritePos + len) % MAX_XTERM_BYTES_PER_TICK;
        ringLen += len;
      });

      unsubParsed = appController.subscribeParsedLines((lines) => {
        if (useAppStore.getState().terminalMode !== 'parsed') return;
        for (const line of lines) {
          parsedQueue.push(line);
        }
        if (parsedQueue.length > 200) {
          parsedQueue.splice(0, parsedQueue.length - 200);
        }
      });

      unsubClear = appController.subscribeTerminalClear(() => {
        ringWritePos = 0;
        ringLen = 0;
        pendingDroppedBytes = 0;
        parsedQueue.length = 0;
        xtermRef.current?.reset();
      });

      ro = new ResizeObserver(() => {
        if (el.clientWidth > 10 && el.clientHeight > 10 && xtermRef.current) {
          try {
            fitRef.current?.fit();
          } catch {
            // Safe guard
          }
        }
      });
      ro.observe(el);
    });

    return () => {
      disposed = true;
      cancelAnimationFrame(rafId);
      if (flushInterval) clearInterval(flushInterval);
      unsub?.();
      unsubParsed?.();
      unsubClear?.();
      ro?.disconnect();
      xtermRef.current?.dispose();
      xtermRef.current = null;
    };
  }, []);

  const handleSend = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!txInput.trim()) return;
    try {
      await appController.sendRawData(txInput, {
        hex: txHexMode,
        appendCrLf: txAppendCrLf,
      });
      setTxInput('');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  };

  const headerActions = (
    <>
      <div className="inline-flex p-0.5 rounded-lg bg-[var(--bg-inset)] border border-[var(--border-control)] text-[10px] font-semibold shrink-0 whitespace-nowrap">
        <button
          onClick={() => setTerminalMode('str')}
          title={locale === 'zh-CN' ? '原始文本流 (ASCII/UTF-8)' : 'Raw Text Stream (ASCII/UTF-8)'}
          className={`px-2 py-0.5 rounded-md transition-colors cursor-pointer ${
            terminalMode === 'str'
              ? 'bg-[var(--bg-card)] text-[var(--accent-teal)] shadow-2xs'
              : 'text-[var(--text-muted)] hover:text-[var(--text-primary)]'
          }`}
        >
          STR
        </button>
        <button
          onClick={() => setTerminalMode('parsed')}
          title={
            locale === 'zh-CN'
              ? '解析后协议文本（AresPlot / JustFloat 等非 ASCII 协议自动启用）'
              : 'Parsed Protocol Text (auto-enabled for non-ASCII protocols)'
          }
          className={`px-2 py-0.5 rounded-md transition-colors cursor-pointer ${
            terminalMode === 'parsed'
              ? 'bg-[var(--bg-card)] text-violet-400 shadow-2xs'
              : 'text-[var(--text-muted)] hover:text-[var(--text-primary)]'
          }`}
        >
          {locale === 'zh-CN' ? '解析' : 'PARSED'}
        </button>
        <button
          onClick={() => setTerminalMode('hex')}
          title={locale === 'zh-CN' ? '原始十六进制字节流' : 'Raw Hexadecimal Stream'}
          className={`px-2 py-0.5 rounded-md transition-colors cursor-pointer ${
            terminalMode === 'hex'
              ? 'bg-[var(--bg-card)] text-[var(--accent-orange)] shadow-2xs'
              : 'text-[var(--text-muted)] hover:text-[var(--text-primary)]'
          }`}
        >
          HEX
        </button>
      </div>

      <div className="w-24 shrink-0">
        <CustomSelect
          size="sm"
          mono
          disabled={terminalMode === 'parsed'}
          value={terminalEncoding}
          options={ENCODING_OPTIONS}
          onChange={(v) => setTerminalEncoding(v)}
        />
      </div>

      <button
        onClick={() => xtermRef.current?.reset()}
        title={t.terminal.clearTerm}
        className="inst-pill px-1.5"
      >
        <Eraser className="w-3.5 h-3.5" />
      </button>
    </>
  );

  return (
    <SubWindowShell
      panelId="terminal"
      title={t.terminal.title}
      accentColor="teal"
      headerActions={headerActions}
    >
      {/* Live Numeric Telemetry Strip */}
      <div className="shrink-0 px-3 py-1.5 border-b border-[var(--border-card)] bg-[var(--bg-inset)]/50 flex items-center gap-1.5 overflow-x-auto no-scrollbar">
        {latestValues.length === 0 ? (
          <span className="text-[11px] text-[var(--text-muted)]">
            {t.terminal.waitingData}
          </span>
        ) : (
          latestValues.map((val, idx) => {
            const cfg = channels[idx];
            const accent = cfg?.color || '#2dd4bf';
            return (
              <div
                key={idx}
                className="shrink-0 flex items-center gap-1.5 pl-2 pr-2.5 py-0.5 rounded-md border border-[var(--border-card)] bg-[var(--bg-card)] text-[11px] font-mono tabular-nums relative overflow-hidden"
              >
                <span
                  className="absolute left-0 top-0 bottom-0 w-[2.5px]"
                  style={{ backgroundColor: accent }}
                />
                <span className="text-[var(--text-muted)] truncate max-w-[84px]">
                  {cfg?.name || `CH${idx + 1}`}
                </span>
                <span className="font-semibold text-[var(--text-primary)]">
                  {Number.isFinite(val) ? val.toFixed(3) : '--'}
                </span>
              </div>
            );
          })
        )}
      </div>

      {/* xterm.js Canvas */}
      <div
        ref={termContainerRef}
        className="flex-1 min-h-0 w-full px-2 py-1"
        style={{ backgroundColor: theme === 'dark' ? '#090b11' : '#f8fafc' }}
      />

      {/* Downlink TX Command Bar */}
      <form
        onSubmit={handleSend}
        className="h-10 shrink-0 px-2.5 flex items-center gap-1.5 border-t border-[var(--border-card)] bg-[var(--bg-card-header)]"
      >
        <input
          type="text"
          value={txInput}
          onChange={(e) => setTxInput(e.target.value)}
          placeholder={t.terminal.sendPlaceholder}
          disabled={!isConnected || dataSource === 'simulated'}
          className="inst-input h-7 flex-1 min-w-0 font-mono"
        />

        <button
          type="button"
          onClick={() => setTxHexMode(!txHexMode)}
          className={`inst-pill h-7 px-2 font-mono text-[10px] ${
            txHexMode ? 'inst-pill-orange' : ''
          }`}
        >
          HEX
        </button>

        {!txHexMode && (
          <button
            type="button"
            onClick={() => setTxAppendCrLf(!txAppendCrLf)}
            className={`inst-pill h-7 px-2 font-mono text-[10px] ${
              txAppendCrLf ? 'inst-pill-active' : ''
            }`}
          >
            CRLF
          </button>
        )}

        <button
          type="submit"
          disabled={!isConnected || dataSource === 'simulated' || !txInput.trim()}
          className="h-7 px-2.5 rounded-lg text-[11px] font-semibold inline-flex items-center gap-1 bg-teal-400 hover:bg-teal-300 text-slate-950 disabled:opacity-30 transition-colors cursor-pointer shrink-0"
        >
          <Send className="w-3 h-3" />
          <span>{t.terminal.sendBtn}</span>
        </button>
      </form>
    </SubWindowShell>
  );
};
