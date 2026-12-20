import React, { useEffect, useRef, useState } from 'react';
import { AlertTriangle, Settings2 } from 'lucide-react';
import { appController } from '../../controller';
import { useAppStore, useT } from '../../store/useAppStore';
import type { FftReport, FftTimestampUnit, FftWindowType } from '../../types/hostBridge';
import { CustomSelect } from '../common/CustomSelect';
import { SubWindowShell } from '../layout/SubWindowShell';

const FFT_SIZES = [256, 512, 1024, 2048, 4096, 8192] as const;
const WINDOW_OPTIONS: Array<{ value: FftWindowType; label: string }> = [
  { value: 'hann', label: 'Hann' },
  { value: 'hamming', label: 'Hamming' },
  { value: 'blackman', label: 'Blackman' },
  { value: 'flattop', label: 'Flat-Top' },
  { value: 'rect', label: 'Rect' },
];
const UNIT_OPTIONS: Array<{ value: FftTimestampUnit; label: string }> = [
  { value: 'us', label: 'μs' },
  { value: 'ms', label: 'ms' },
  { value: 's', label: 's' },
];

const FFT_VERT_SRC = `
attribute vec2 aPos;
uniform vec2 uScale;
uniform vec2 uOffset;
void main() {
  vec2 ndc = (aPos - uOffset) * uScale - vec2(1.0, 1.0);
  gl_Position = vec4(ndc, 0.0, 1.0);
}
`;
const FFT_FRAG_SRC = `
precision mediump float;
uniform vec4 uColor;
void main() {
  gl_FragColor = uColor;
}
`;

function hexToRgba(hex: string): [number, number, number, number] {
  const clean = hex.replace('#', '');
  const n = parseInt(clean, 16);
  if (!Number.isFinite(n)) return [0.18, 0.83, 0.75, 1];
  return [((n >> 16) & 0xff) / 255, ((n >> 8) & 0xff) / 255, (n & 0xff) / 255, 1];
}

function initFftGl(gl: WebGLRenderingContext) {
  const compile = (type: number, src: string) => {
    const sh = gl.createShader(type);
    if (!sh) return null;
    gl.shaderSource(sh, src);
    gl.compileShader(sh);
    if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
      gl.deleteShader(sh);
      return null;
    }
    return sh;
  };
  const vs = compile(gl.VERTEX_SHADER, FFT_VERT_SRC);
  const fs = compile(gl.FRAGMENT_SHADER, FFT_FRAG_SRC);
  if (!vs || !fs) return null;
  const program = gl.createProgram();
  if (!program) return null;
  gl.attachShader(program, vs);
  gl.attachShader(program, fs);
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    gl.deleteProgram(program);
    return null;
  }
  return {
    program,
    aPos: gl.getAttribLocation(program, 'aPos'),
    uScale: gl.getUniformLocation(program, 'uScale'),
    uOffset: gl.getUniformLocation(program, 'uOffset'),
    uColor: gl.getUniformLocation(program, 'uColor'),
    vbo: gl.createBuffer(),
  };
}

export const FftSpectrumView: React.FC = () => {
  const t = useT();
  const theme = useAppStore((s) => s.theme);
  const channels = useAppStore((s) => s.channels);
  const fftConfig = useAppStore((s) => s.fftConfig);
  const bufferedPoints = useAppStore((s) => s.bufferedPoints);
  const updateFftConfig = useAppStore((s) => s.updateFftConfig);

  const wrapperRef = useRef<HTMLDivElement | null>(null);
  const glCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const hudCanvasRef = useRef<HTMLCanvasElement | null>(null);

  const [configOpen, setConfigOpen] = useState(false);
  const [summary, setSummary] = useState<{
    sampleRateHz: number;
    nonMonotonicWarning: boolean;
    nonMonotonicCount: number;
    topPeaks: Array<{ chName: string; color: string; freq: number; amp: number; db: number }>;
  }>({
    sampleRateHz: 0,
    nonMonotonicWarning: false,
    nonMonotonicCount: 0,
    topPeaks: [],
  });

  const hoverRef = useRef<{ x: number; y: number } | null>(null);
  const dirtyRef = useRef(true);
  const lastReportRef = useRef<FftReport | null>(null);

  // 首次打开或通道列表就绪且未选择通道时，默认选中首条非时间戳信号通道
  useEffect(() => {
    if (fftConfig.selectedChannels.length === 0 && channels.length > 0) {
      const defCh =
        fftConfig.timeSource === 'channel' && fftConfig.timestampChannel === 0 && channels.length > 1
          ? 1
          : 0;
      updateFftConfig({ selectedChannels: [defCh] });
    }
  }, [channels.length, fftConfig.selectedChannels.length, fftConfig.timeSource, fftConfig.timestampChannel, updateFftConfig]);

  useEffect(() => {
    dirtyRef.current = true;
  }, [theme, channels, fftConfig, bufferedPoints]);

  useEffect(() => {
    const wrapper = wrapperRef.current;
    const glCanvas = glCanvasRef.current;
    const hudCanvas = hudCanvasRef.current;
    if (!wrapper || !glCanvas || !hudCanvas) return;
    const hudCtx = hudCanvas.getContext('2d');
    if (!hudCtx) return;

    let gl: WebGLRenderingContext | null =
      (glCanvas.getContext('webgl2', { antialias: true, alpha: false }) ||
        glCanvas.getContext('webgl', { antialias: true, alpha: false })) as WebGLRenderingContext | null;
    let glRes = gl ? initFftGl(gl) : null;
    let contextLost = false;

    const onLost = (ev: Event) => {
      ev.preventDefault();
      contextLost = true;
      glRes = null;
    };
    const onRestored = () => {
      contextLost = false;
      gl =
        (glCanvas.getContext('webgl2', { antialias: true, alpha: false }) ||
          glCanvas.getContext('webgl', { antialias: true, alpha: false })) as WebGLRenderingContext | null;
      glRes = gl ? initFftGl(gl) : null;
      dirtyRef.current = true;
    };
    glCanvas.addEventListener('webglcontextlost', onLost);
    glCanvas.addEventListener('webglcontextrestored', onRestored);

    let scratch = new Float32Array(8192 * 2);
    const ensureScratch = (floats: number) => {
      if (floats > scratch.length) {
        let next = scratch.length * 2;
        while (next < floats) next *= 2;
        scratch = new Float32Array(next);
      }
    };

    let dpr = Math.min(window.devicePixelRatio || 1, 2);
    let cssW = Math.max(100, wrapper.clientWidth);
    let cssH = Math.max(100, wrapper.clientHeight);
    const resize = () => {
      dpr = Math.min(window.devicePixelRatio || 1, 2);
      cssW = Math.max(100, wrapper.clientWidth);
      cssH = Math.max(100, wrapper.clientHeight);
      glCanvas.width = Math.floor(cssW * dpr);
      glCanvas.height = Math.floor(cssH * dpr);
      hudCanvas.width = Math.floor(cssW * dpr);
      hudCanvas.height = Math.floor(cssH * dpr);
      dirtyRef.current = true;
    };
    resize();
    const ro = new ResizeObserver(resize);
    ro.observe(wrapper);

    let rafId = 0;
    let lastComputeMs = 0;
    let lastSeq = -1;

    const renderFrame = (nowMs: number) => {
      if (document.visibilityState === 'hidden') {
        rafId = 0;
        return;
      }
      rafId = requestAnimationFrame(renderFrame);

      const rb = appController.ringBuffer;
      const curSeq = rb.writeSequence;
      const needRecompute = (curSeq !== lastSeq && nowMs - lastComputeMs > 90) || dirtyRef.current;
      if (!needRecompute) return;

      lastSeq = curSeq;
      dirtyRef.current = false;

      if (curSeq !== lastSeq || nowMs - lastComputeMs > 90 || !lastReportRef.current) {
        lastReportRef.current = appController.getFftReport();
        lastComputeMs = nowMs;
      }
      const report = lastReportRef.current!;
      const st = useAppStore.getState();
      const isDark = st.theme === 'dark';
      const isDb = st.fftConfig.scaleMode === 'db';

      const padLeft = 56;
      const padRight = 16;
      const padTop = 18;
      const padBottom = 26;
      const plotW = Math.max(20, cssW - padLeft - padRight);
      const plotH = Math.max(20, cssH - padTop - padBottom);

      const fMax = Math.max(1, report.sampleRateHz * 0.5);
      let yMin = isDb ? -100 : 0;
      let yMax = isDb ? 0 : 1;
      if (report.channels.length > 0) {
        if (isDb) {
          yMin = Math.min(...report.channels.map((c) => c.minDb));
          yMax = Math.max(...report.channels.map((c) => c.maxDb));
          if (yMax - yMin < 10) yMax = yMin + 10;
        } else {
          yMin = 0;
          yMax = Math.max(1e-6, ...report.channels.map((c) => c.maxMagnitude)) * 1.15;
        }
      }

      // WebGL pass
      if (gl && glRes && !contextLost) {
        gl.viewport(0, 0, glCanvas.width, glCanvas.height);
        gl.disable(gl.SCISSOR_TEST);
        if (isDark) gl.clearColor(0.035, 0.043, 0.067, 1.0);
        else gl.clearColor(1.0, 1.0, 1.0, 1.0);
        gl.clear(gl.COLOR_BUFFER_BIT);

        if (report.channels.length > 0) {
          const glX = Math.floor(padLeft * dpr);
          const glY = Math.floor(padBottom * dpr);
          const glW = Math.max(1, Math.floor(plotW * dpr));
          const glH = Math.max(1, Math.floor(plotH * dpr));
          gl.enable(gl.SCISSOR_TEST);
          gl.viewport(glX, glY, glW, glH);
          gl.scissor(glX, glY, glW, glH);

          gl.useProgram(glRes.program);
          gl.bindBuffer(gl.ARRAY_BUFFER, glRes.vbo);
          gl.enableVertexAttribArray(glRes.aPos);
          gl.vertexAttribPointer(glRes.aPos, 2, gl.FLOAT, false, 0, 0);
          gl.uniform2f(glRes.uOffset, 0, yMin);
          gl.uniform2f(glRes.uScale, 2.0 / fMax, 2.0 / (yMax - yMin));

          for (const ch of report.channels) {
            const vals = isDb ? ch.dbValues : ch.magnitudes;
            const n = ch.frequencies.length;
            if (n < 2) continue;
            ensureScratch(n * 2);
            let floats = 0;
            for (let i = 0; i < n; i++) {
              scratch[floats++] = ch.frequencies[i];
              scratch[floats++] = vals[i];
            }
            const [r, g, b, a] = hexToRgba(ch.color);
            gl.uniform4f(glRes.uColor, r, g, b, a);
            gl.bufferData(gl.ARRAY_BUFFER, scratch.subarray(0, floats), gl.STREAM_DRAW);
            gl.drawArrays(gl.LINE_STRIP, 0, n);
          }
        }
      }

      // 2D HUD pass: grid, labels, top-3 peak tags, hover crosshair (+ 2D fallback)
      hudCtx.save();
      hudCtx.scale(dpr, dpr);
      hudCtx.clearRect(0, 0, cssW, cssH);

      if (!gl || !glRes || contextLost) {
        hudCtx.fillStyle = isDark ? '#090b11' : '#ffffff';
        hudCtx.fillRect(0, 0, cssW, cssH);
      }

      const toPxX = (f: number) => padLeft + (f / fMax) * plotW;
      const toPxY = (y: number) => padTop + ((yMax - y) / (yMax - yMin)) * plotH;

      const gridColor = isDark ? 'rgba(148,163,184,0.08)' : 'rgba(15,23,42,0.06)';
      hudCtx.strokeStyle = gridColor;
      hudCtx.fillStyle = '#64748b';
      hudCtx.font = '10px "JetBrains Mono", ui-monospace, monospace';
      hudCtx.lineWidth = 1;

      const formatLinearMag = (val: number): string => {
        const abs = Math.abs(val);
        if (abs === 0) return '0';
        if (abs >= 100) return val.toFixed(1);
        if (abs >= 1) return val.toFixed(2);
        if (abs >= 0.01) return val.toFixed(3);
        if (abs >= 1e-4) return `${(val * 1000).toFixed(2)}m`;
        return val.toExponential(1);
      };

      const yDivs = 5;
      hudCtx.textAlign = 'right';
      hudCtx.textBaseline = 'middle';
      for (let d = 0; d <= yDivs; d++) {
        const frac = d / yDivs;
        const py = padTop + frac * plotH;
        const v = yMax - frac * (yMax - yMin);
        hudCtx.beginPath();
        hudCtx.moveTo(padLeft, Math.round(py) + 0.5);
        hudCtx.lineTo(padLeft + plotW, Math.round(py) + 0.5);
        hudCtx.stroke();
        hudCtx.fillText(isDb ? `${v.toFixed(0)}dB` : formatLinearMag(v), padLeft - 6, py);
      }

      const xDivs = 6;
      hudCtx.textAlign = 'center';
      hudCtx.textBaseline = 'top';
      for (let d = 0; d <= xDivs; d++) {
        const frac = d / xDivs;
        const px = padLeft + frac * plotW;
        const f = frac * fMax;
        hudCtx.beginPath();
        hudCtx.moveTo(Math.round(px) + 0.5, padTop);
        hudCtx.lineTo(Math.round(px) + 0.5, padTop + plotH);
        hudCtx.stroke();
        hudCtx.fillText(f >= 1000 ? `${(f / 1000).toFixed(2)}kHz` : `${f.toFixed(1)}Hz`, px, padTop + plotH + 6);
      }

      // 2D fallback spectrum line if WebGL unavailable
      if ((!gl || !glRes || contextLost) && report.channels.length > 0) {
        hudCtx.save();
        hudCtx.beginPath();
        hudCtx.rect(padLeft, padTop, plotW, plotH);
        hudCtx.clip();
        for (const ch of report.channels) {
          const vals = isDb ? ch.dbValues : ch.magnitudes;
          hudCtx.strokeStyle = ch.color;
          hudCtx.lineWidth = 1.4;
          hudCtx.beginPath();
          for (let i = 0; i < ch.frequencies.length; i++) {
            const px = toPxX(ch.frequencies[i]);
            const py = toPxY(vals[i]);
            if (i === 0) hudCtx.moveTo(px, py);
            else hudCtx.lineTo(px, py);
          }
          hudCtx.stroke();
        }
        hudCtx.restore();
      }

      // Top-3 peak labels on primary channel
      const peakList: Array<{ chName: string; color: string; freq: number; amp: number; db: number }> = [];
      for (const ch of report.channels) {
        for (const pk of ch.peaks) {
          peakList.push({
            chName: ch.name,
            color: ch.color,
            freq: pk.frequencyHz,
            amp: pk.amplitude,
            db: pk.db,
          });
        }
      }
      peakList.sort((a, b) => b.amp - a.amp);
      const top3 = peakList.slice(0, 3);

      const placedBoxes: Array<{ x: number; y: number; w: number; h: number }> = [];
      const boxH = 15;
      top3.forEach((pk, idx) => {
        const px = toPxX(pk.freq);
        const py = toPxY(isDb ? pk.db : pk.amp);
        if (px < padLeft || px > padLeft + plotW) return;
        const clampedY = Math.max(padTop + 6, Math.min(padTop + plotH - 6, py));
        hudCtx.fillStyle = pk.color;
        hudCtx.beginPath();
        hudCtx.arc(px, clampedY, 3, 0, Math.PI * 2);
        hudCtx.fill();

        const tag = `${idx + 1}: ${pk.freq.toFixed(1)}Hz (${isDb ? `${pk.db.toFixed(1)}dB` : formatLinearMag(pk.amp)})`;
        hudCtx.font = 'bold 10px "JetBrains Mono", ui-monospace, monospace';
        const tw = Math.min(Math.max(40, plotW - 4), hudCtx.measureText(tag).width + 8);
        const lx = Math.max(padLeft + 2, Math.min(padLeft + plotW - tw - 2, px - tw / 2));
        let ly = Math.max(padTop + 2, Math.min(padTop + plotH - boxH - 2, clampedY - 20));
        for (let attempt = 0; attempt < 6; attempt++) {
          const overlaps = placedBoxes.some(
            (b) => lx < b.x + b.w + 2 && lx + tw + 2 > b.x && ly < b.y + b.h + 2 && ly + boxH + 2 > b.y
          );
          if (!overlaps) break;
          ly += boxH + 4;
          if (ly + boxH > padTop + plotH - 2) {
            ly = Math.max(padTop + 2, padTop + plotH - boxH - 2);
            break;
          }
        }
        placedBoxes.push({ x: lx, y: ly, w: tw, h: boxH });
        hudCtx.fillStyle = isDark ? 'rgba(9,11,17,0.85)' : 'rgba(255,255,255,0.9)';
        hudCtx.strokeStyle = pk.color;
        hudCtx.lineWidth = 1;
        hudCtx.fillRect(lx, ly, tw, boxH);
        hudCtx.strokeRect(lx, ly, tw, boxH);
        hudCtx.fillStyle = isDark ? '#f1f5f9' : '#0f172a';
        hudCtx.textAlign = 'left';
        hudCtx.textBaseline = 'middle';
        hudCtx.fillText(tag, lx + 4, ly + boxH / 2);
      });

      // Mouse crosshair cursor readout
      const hp = hoverRef.current;
      if (hp && hp.x >= padLeft && hp.x <= padLeft + plotW && hp.y >= padTop && hp.y <= padTop + plotH) {
        const hoverFreq = ((hp.x - padLeft) / plotW) * fMax;
        hudCtx.strokeStyle = isDark ? 'rgba(255,255,255,0.28)' : 'rgba(15,23,42,0.28)';
        hudCtx.setLineDash([2, 3]);
        hudCtx.beginPath();
        hudCtx.moveTo(hp.x, padTop);
        hudCtx.lineTo(hp.x, padTop + plotH);
        hudCtx.moveTo(padLeft, hp.y);
        hudCtx.lineTo(padLeft + plotW, hp.y);
        hudCtx.stroke();
        hudCtx.setLineDash([]);

        const yVal = yMax - ((hp.y - padTop) / plotH) * (yMax - yMin);
        const label = `${hoverFreq.toFixed(2)} Hz · ${isDb ? `${yVal.toFixed(1)} dB` : yVal.toFixed(4)}`;
        hudCtx.font = '10px "JetBrains Mono", ui-monospace, monospace';
        const lw = hudCtx.measureText(label).width + 10;
        const bx = Math.min(padLeft + plotW - lw - 4, Math.max(padLeft + 4, hp.x + 8));
        const by = Math.max(padTop + 4, hp.y - 20);
        hudCtx.fillStyle = 'rgba(2,6,23,0.88)';
        hudCtx.fillRect(bx, by, lw, 16);
        hudCtx.fillStyle = '#e2e8f0';
        hudCtx.textAlign = 'left';
        hudCtx.textBaseline = 'middle';
        hudCtx.fillText(label, bx + 5, by + 8);
      }

      hudCtx.strokeStyle = isDark ? 'rgba(255,255,255,0.08)' : 'rgba(15,23,42,0.1)';
      hudCtx.strokeRect(padLeft + 0.5, padTop + 0.5, plotW - 1, plotH - 1);
      hudCtx.restore();

      setSummary({
        sampleRateHz: report.sampleRateHz,
        nonMonotonicWarning: report.nonMonotonicWarning,
        nonMonotonicCount: report.nonMonotonicCount,
        topPeaks: top3,
      });
    };

    const onVisibility = () => {
      if (document.visibilityState === 'hidden') {
        if (rafId) {
          cancelAnimationFrame(rafId);
          rafId = 0;
        }
      } else if (!rafId) {
        dirtyRef.current = true;
        rafId = requestAnimationFrame(renderFrame);
      }
    };
    document.addEventListener('visibilitychange', onVisibility);

    rafId = requestAnimationFrame(renderFrame);
    return () => {
      if (rafId) cancelAnimationFrame(rafId);
      ro.disconnect();
      document.removeEventListener('visibilitychange', onVisibility);
      glCanvas.removeEventListener('webglcontextlost', onLost);
      glCanvas.removeEventListener('webglcontextrestored', onRestored);
    };
  }, []);

  const toggleSelectedChannel = (idx: number) => {
    const cur = fftConfig.selectedChannels;
    if (cur.includes(idx)) {
      if (cur.length <= 1) return;
      updateFftConfig({ selectedChannels: cur.filter((c) => c !== idx) });
    } else {
      updateFftConfig({ selectedChannels: [...cur, idx].sort((a, b) => a - b) });
    }
  };

  const chOptions = Array.from(
    { length: Math.max(channels.length, appController.ringBuffer.channelCount, 1) },
    (_, idx) => ({
      value: idx,
      label: channels[idx]?.name || `CH${idx + 1}`,
    })
  );

  const headerCenter = (
    <div className="flex items-center gap-1.5 text-[10px] font-mono tabular-nums text-[var(--text-secondary)] shrink-0 whitespace-nowrap">
      <span className="px-1.5 py-0.5 rounded bg-[var(--bg-inset)] border border-[var(--border-card)] whitespace-nowrap shrink-0">
        Fs: {summary.sampleRateHz > 0 ? `${summary.sampleRateHz.toFixed(1)} Hz` : '--'}
      </span>
      <span className="px-1.5 py-0.5 rounded bg-[var(--bg-inset)] border border-[var(--border-card)]">
        N={fftConfig.fftSize}
      </span>
      {summary.nonMonotonicWarning && (
        <span
          title={`${t.fft.nonMonotonicWarn} (${summary.nonMonotonicCount})`}
          className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-amber-500/20 border border-amber-400/50 text-amber-300 font-semibold"
        >
          <AlertTriangle className="w-3 h-3" />
          <span>{t.fft.nonMonotonicShort}</span>
        </span>
      )}
    </div>
  );

  const headerActions = (
    <>
      <button
        type="button"
        onClick={() => updateFftConfig({ scaleMode: fftConfig.scaleMode === 'db' ? 'linear' : 'db' })}
        className={`inst-pill ${fftConfig.scaleMode === 'db' ? 'inst-pill-active' : ''}`}
      >
        {fftConfig.scaleMode === 'db' ? 'dB' : 'Linear'}
      </button>
      <button
        type="button"
        onClick={() => updateFftConfig({ removeDc: !fftConfig.removeDc })}
        className={`inst-pill ${fftConfig.removeDc ? 'inst-pill-active' : ''}`}
      >
        {t.fft.removeDc}
      </button>
      <button
        type="button"
        onClick={() => setConfigOpen((v) => !v)}
        className={`inst-pill ${configOpen ? 'inst-pill-active' : ''}`}
      >
        <Settings2 className="w-3 h-3" />
        <span>FFT</span>
      </button>
    </>
  );

  return (
    <SubWindowShell
      panelId="fft"
      title={t.fft.title}
      accentColor="teal"
      headerCenter={headerCenter}
      headerActions={headerActions}
    >
      <div ref={wrapperRef} className="flex-1 min-h-0 w-full relative select-none">
        <canvas ref={glCanvasRef} className="absolute inset-0 w-full h-full block pointer-events-none" />
        <canvas
          ref={hudCanvasRef}
          onPointerMove={(e) => {
            const rect = e.currentTarget.getBoundingClientRect();
            hoverRef.current = { x: e.clientX - rect.left, y: e.clientY - rect.top };
            dirtyRef.current = true;
          }}
          onPointerLeave={() => {
            hoverRef.current = null;
            dirtyRef.current = true;
          }}
          className="absolute inset-0 w-full h-full block cursor-crosshair"
        />

        {summary.nonMonotonicWarning && (
          <div className="sm:hidden absolute top-2 left-2 right-2 px-2 py-1 rounded-md bg-amber-500/20 border border-amber-400/50 text-amber-300 text-[10px] font-semibold flex items-center gap-1.5 pointer-events-none">
            <AlertTriangle className="w-3 h-3 shrink-0" />
            <span className="truncate">{t.fft.nonMonotonicWarn} ({summary.nonMonotonicCount})</span>
          </div>
        )}

        {configOpen && (
          <div className="absolute top-2.5 right-2.5 w-72 p-3 rounded-xl shadow-2xl border border-[var(--border-control)] bg-[var(--bg-card)]/95 backdrop-blur-md z-20 space-y-2.5 text-xs">
            <div className="grid grid-cols-2 gap-2">
              <div className="space-y-1">
                <span className="text-[10px] text-[var(--text-muted)] block">{t.fft.fftSize}</span>
                <CustomSelect
                  size="sm"
                  mono
                  value={fftConfig.fftSize}
                  options={FFT_SIZES.map((n) => ({ value: n, label: String(n) }))}
                  onChange={(v) => updateFftConfig({ fftSize: v })}
                />
              </div>
              <div className="space-y-1">
                <span className="text-[10px] text-[var(--text-muted)] block">{t.fft.windowType}</span>
                <CustomSelect
                  size="sm"
                  value={fftConfig.windowType}
                  options={WINDOW_OPTIONS}
                  onChange={(v) => updateFftConfig({ windowType: v })}
                />
              </div>
            </div>

            <div className="pt-1 border-t border-[var(--border-card)] space-y-1.5">
              <span className="text-[10px] text-[var(--text-muted)] block">{t.fft.timeSource}</span>
              <div className="grid grid-cols-2 gap-1 p-0.5 rounded-lg bg-[var(--bg-inset)] border border-[var(--border-card)]">
                <button
                  type="button"
                  onClick={() => updateFftConfig({ timeSource: 'browser' })}
                  className={`h-6 rounded-md text-[10px] font-semibold cursor-pointer ${
                    fftConfig.timeSource === 'browser'
                      ? 'bg-teal-400/18 text-[var(--accent-teal)]'
                      : 'text-[var(--text-muted)]'
                  }`}
                >
                  {t.fft.browserTime}
                </button>
                <button
                  type="button"
                  onClick={() => updateFftConfig({ timeSource: 'channel' })}
                  className={`h-6 rounded-md text-[10px] font-semibold cursor-pointer ${
                    fftConfig.timeSource === 'channel'
                      ? 'bg-teal-400/18 text-[var(--accent-teal)]'
                      : 'text-[var(--text-muted)]'
                  }`}
                >
                  {t.fft.channelTime}
                </button>
              </div>

              {fftConfig.timeSource === 'channel' && (
                <div className="space-y-1.5 pt-1">
                  <div className="grid grid-cols-3 gap-1.5">
                    <div className="col-span-2 min-w-0">
                      <CustomSelect
                        size="sm"
                        mono
                        value={fftConfig.timestampChannel}
                        options={chOptions}
                        onChange={(v) => updateFftConfig({ timestampChannel: v })}
                      />
                    </div>
                    <div className="min-w-0">
                      <CustomSelect
                        size="sm"
                        mono
                        value={fftConfig.timestampUnit}
                        options={UNIT_OPTIONS}
                        onChange={(v) => updateFftConfig({ timestampUnit: v })}
                      />
                    </div>
                  </div>
                  <label className="flex items-center justify-between text-[11px] cursor-pointer">
                    <span className="text-[var(--text-secondary)]">{t.fft.hideTimestampInPlot}</span>
                    <input
                      type="checkbox"
                      checked={fftConfig.hideTimestampInPlot}
                      onChange={(e) => updateFftConfig({ hideTimestampInPlot: e.target.checked })}
                      className="accent-teal-400"
                    />
                  </label>
                </div>
              )}
            </div>

            <div className="pt-1 border-t border-[var(--border-card)] space-y-1.5">
              <span className="text-[10px] text-[var(--text-muted)] block">{t.fft.channels}</span>
              <div className="flex flex-wrap gap-1 max-h-24 overflow-y-auto">
                {chOptions.map((ch) => {
                  const selected = fftConfig.selectedChannels.includes(ch.value);
                  const color = channels[ch.value]?.color || '#2dd4bf';
                  return (
                    <button
                      key={ch.value}
                      type="button"
                      onClick={() => toggleSelectedChannel(ch.value)}
                      className={`inline-flex items-center gap-1 h-5 px-2 rounded text-[10px] font-mono border cursor-pointer ${
                        selected
                          ? 'border-teal-400/50 bg-teal-400/12 text-[var(--text-primary)]'
                          : 'border-[var(--border-card)] text-[var(--text-muted)] opacity-60'
                      }`}
                    >
                      <span className="w-1.5 h-1.5 rounded-full" style={{ backgroundColor: color }} />
                      {ch.label}
                    </button>
                  );
                })}
              </div>
            </div>
          </div>
        )}
      </div>
    </SubWindowShell>
  );
};
