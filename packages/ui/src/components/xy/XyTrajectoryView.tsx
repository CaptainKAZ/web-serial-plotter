import React, { useEffect, useRef, useState } from 'react';
import { Lock, Plus, RotateCcw, Settings2, Trash2, Unlock } from 'lucide-react';
import { appController } from '../../controller';
import { SERIES_PALETTE, useAppStore, useT } from '../../store/useAppStore';
import { CustomSelect } from '../common/CustomSelect';
import { SubWindowShell } from '../layout/SubWindowShell';

const XY_VERT_SRC = `
attribute vec2 aPos;
attribute float aAlpha;
uniform vec2 uCenter;
uniform vec2 uHalfSpan;
varying float vAlpha;
void main() {
  vec2 ndc = (aPos - uCenter) / uHalfSpan;
  gl_Position = vec4(ndc, 0.0, 1.0);
  vAlpha = aAlpha;
}
`;

const XY_FRAG_SRC = `
precision mediump float;
uniform vec3 uColor;
uniform float uBaseAlpha;
varying float vAlpha;
void main() {
  gl_FragColor = vec4(uColor, uBaseAlpha * vAlpha);
}
`;

function hexToRgbNorm(hex: string): [number, number, number] {
  const clean = hex.replace('#', '');
  const num = parseInt(clean, 16);
  if (!Number.isFinite(num)) return [0.18, 0.83, 0.75];
  return [
    ((num >> 16) & 0xff) / 255,
    ((num >> 8) & 0xff) / 255,
    (num & 0xff) / 255,
  ];
}

interface XyGlResources {
  program: WebGLProgram;
  aPos: number;
  aAlpha: number;
  uCenter: WebGLUniformLocation | null;
  uHalfSpan: WebGLUniformLocation | null;
  uColor: WebGLUniformLocation | null;
  uBaseAlpha: WebGLUniformLocation | null;
  vbo: WebGLBuffer | null;
}

function initXyGlProgram(gl: WebGLRenderingContext): XyGlResources | null {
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
  const vs = compile(gl.VERTEX_SHADER, XY_VERT_SRC);
  const fs = compile(gl.FRAGMENT_SHADER, XY_FRAG_SRC);
  if (!vs || !fs) return null;
  const prog = gl.createProgram();
  if (!prog) return null;
  gl.attachShader(prog, vs);
  gl.attachShader(prog, fs);
  gl.linkProgram(prog);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
    gl.deleteProgram(prog);
    return null;
  }
  return {
    program: prog,
    aPos: gl.getAttribLocation(prog, 'aPos'),
    aAlpha: gl.getAttribLocation(prog, 'aAlpha'),
    uCenter: gl.getUniformLocation(prog, 'uCenter'),
    uHalfSpan: gl.getUniformLocation(prog, 'uHalfSpan'),
    uColor: gl.getUniformLocation(prog, 'uColor'),
    uBaseAlpha: gl.getUniformLocation(prog, 'uBaseAlpha'),
    vbo: gl.createBuffer(),
  };
}

function fmtNum(v: number): string {
  const abs = Math.abs(v);
  if (abs === 0) return '0.00';
  if (abs >= 10000 || abs < 0.01) return v.toExponential(1);
  if (abs >= 100) return v.toFixed(1);
  return v.toFixed(2);
}

export const XyTrajectoryView: React.FC = () => {
  const t = useT();
  const theme = useAppStore((s) => s.theme);
  const channels = useAppStore((s) => s.channels);
  const xyConfig = useAppStore((s) => s.xyConfig);
  const bufferedPoints = useAppStore((s) => s.bufferedPoints);
  const updateXyConfig = useAppStore((s) => s.updateXyConfig);
  const addXyPair = useAppStore((s) => s.addXyPair);
  const updateXyPair = useAppStore((s) => s.updateXyPair);
  const removeXyPair = useAppStore((s) => s.removeXyPair);

  const wrapperRef = useRef<HTMLDivElement | null>(null);
  const glCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const hudCanvasRef = useRef<HTMLCanvasElement | null>(null);

  const [configOpen, setConfigOpen] = useState(false);
  const [headReadout, setHeadReadout] = useState<Array<{ label: string; color: string; x: number; y: number }>>([]);

  const viewRef = useRef({
    cx: 0,
    cy: 0,
    halfX: 1.5,
    halfY: 1.5,
    dragging: false,
    dragStartX: 0,
    dragStartY: 0,
    dragCx: 0,
    dragCy: 0,
    dirty: true,
  });

  useEffect(() => {
    viewRef.current.dirty = true;
  }, [theme, channels, xyConfig, bufferedPoints]);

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
    let glRes: XyGlResources | null = gl ? initXyGlProgram(gl) : null;
    let contextLost = false;

    const onContextLost = (ev: Event) => {
      ev.preventDefault();
      contextLost = true;
      glRes = null;
    };
    const onContextRestored = () => {
      contextLost = false;
      gl =
        (glCanvas.getContext('webgl2', { antialias: true, alpha: false }) ||
          glCanvas.getContext('webgl', { antialias: true, alpha: false })) as WebGLRenderingContext | null;
      glRes = gl ? initXyGlProgram(gl) : null;
      viewRef.current.dirty = true;
    };
    glCanvas.addEventListener('webglcontextlost', onContextLost);
    glCanvas.addEventListener('webglcontextrestored', onContextRestored);

    // Interleaved [x, y, alpha] scratch buffer (Zero GC per frame)
    let scratch = new Float32Array(12000 * 3);
    const ensureScratch = (floatsNeeded: number) => {
      if (floatsNeeded > scratch.length) {
        let next = scratch.length * 2;
        while (next < floatsNeeded) next *= 2;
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
      viewRef.current.dirty = true;
    };
    resize();

    const ro = new ResizeObserver(resize);
    ro.observe(wrapper);

    let rafId = 0;
    let lastSeq = -1;
    let lastHudMs = 0;

    const renderFrame = (nowMs: number) => {
      if (document.visibilityState === 'hidden') {
        rafId = 0;
        return;
      }
      rafId = requestAnimationFrame(renderFrame);

      const rb = appController.ringBuffer;
      const curSeq = rb.writeSequence;
      if (curSeq === lastSeq && !viewRef.current.dirty) {
        return;
      }
      lastSeq = curSeq;
      viewRef.current.dirty = false;

      const st = useAppStore.getState();
      const cfg = st.xyConfig;
      const isDark = st.theme === 'dark';

      const padLeft = 48;
      const padRight = 16;
      const padTop = 14;
      const padBottom = 26;
      const plotW = Math.max(20, cssW - padLeft - padRight);
      const plotH = Math.max(20, cssH - padTop - padBottom);
      const aspect = plotW / plotH;

      const activePairs = cfg.pairs.filter(
        (p) => p.enabled && p.xChannel < rb.channelCount && p.yChannel < rb.channelCount
      );
      const trail = Math.max(32, Math.min(100_000, cfg.trailLength));
      const startIdx = Math.max(0, rb.length - trail);
      const count = rb.length - startIdx;

      // Auto-Fit bounding box
      if (cfg.autoFit && count > 0 && activePairs.length > 0) {
        let minX = Number.POSITIVE_INFINITY;
        let maxX = Number.NEGATIVE_INFINITY;
        let minY = Number.POSITIVE_INFINITY;
        let maxY = Number.NEGATIVE_INFINITY;
        const stride = Math.max(1, Math.floor(count / 1500));
        for (const p of activePairs) {
          for (let i = startIdx; i < rb.length; i += stride) {
            const x = rb.getChannelValueAt(p.xChannel, i);
            const y = rb.getChannelValueAt(p.yChannel, i);
            if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
            if (x < minX) minX = x;
            if (x > maxX) maxX = x;
            if (y < minY) minY = y;
            if (y > maxY) maxY = y;
          }
        }
        if (Number.isFinite(minX) && Number.isFinite(minY)) {
          const spanX = Math.max(1e-4, maxX - minX);
          const spanY = Math.max(1e-4, maxY - minY);
          const targetCx = (minX + maxX) * 0.5;
          const targetCy = (minY + maxY) * 0.5;
          let targetHx = spanX * 0.58;
          let targetHy = spanY * 0.58;
          if (cfg.lockAspect1To1) {
            const neededHy = targetHx / aspect;
            if (neededHy > targetHy) targetHy = neededHy;
            else targetHx = targetHy * aspect;
          }
          viewRef.current.cx += (targetCx - viewRef.current.cx) * 0.35;
          viewRef.current.cy += (targetCy - viewRef.current.cy) * 0.35;
          viewRef.current.halfX += (targetHx - viewRef.current.halfX) * 0.35;
          viewRef.current.halfY += (targetHy - viewRef.current.halfY) * 0.35;
        }
      }

      const cx = viewRef.current.cx;
      const cy = viewRef.current.cy;
      let halfX = Math.max(1e-6, viewRef.current.halfX);
      let halfY = Math.max(1e-6, viewRef.current.halfY);
      if (cfg.lockAspect1To1) {
        halfX = halfY * aspect;
      }

      const heads: Array<{ label: string; color: string; x: number; y: number }> = [];

      // WebGL Pass
      if (gl && glRes && !contextLost) {
        gl.viewport(0, 0, glCanvas.width, glCanvas.height);
        gl.disable(gl.SCISSOR_TEST);
        if (isDark) gl.clearColor(0.035, 0.043, 0.067, 1.0);
        else gl.clearColor(1.0, 1.0, 1.0, 1.0);
        gl.clear(gl.COLOR_BUFFER_BIT);

        if (count > 1 && activePairs.length > 0) {
          const glX = Math.floor(padLeft * dpr);
          const glY = Math.floor(padBottom * dpr);
          const glW = Math.max(1, Math.floor(plotW * dpr));
          const glH = Math.max(1, Math.floor(plotH * dpr));

          gl.enable(gl.SCISSOR_TEST);
          gl.viewport(glX, glY, glW, glH);
          gl.scissor(glX, glY, glW, glH);
          gl.enable(gl.BLEND);
          gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);

          gl.useProgram(glRes.program);
          gl.bindBuffer(gl.ARRAY_BUFFER, glRes.vbo);
          gl.enableVertexAttribArray(glRes.aPos);
          gl.enableVertexAttribArray(glRes.aAlpha);
          gl.vertexAttribPointer(glRes.aPos, 2, gl.FLOAT, false, 12, 0);
          gl.vertexAttribPointer(glRes.aAlpha, 1, gl.FLOAT, false, 12, 8);
          gl.uniform2f(glRes.uCenter, cx, cy);
          gl.uniform2f(glRes.uHalfSpan, halfX, halfY);

          const invCount = 1 / Math.max(1, count - 1);
          for (const pair of activePairs) {
            const [r, g, b] = hexToRgbNorm(pair.color);
            gl.uniform3f(glRes.uColor, r, g, b);
            gl.uniform1f(glRes.uBaseAlpha, 0.95);

            ensureScratch(count * 3);
            let floats = 0;
            let lastX = Number.NaN;
            let lastY = Number.NaN;

            const flush = () => {
              const nVerts = (floats / 3) | 0;
              if (nVerts >= 2) {
                gl!.bufferData(gl!.ARRAY_BUFFER, scratch.subarray(0, floats), gl!.STREAM_DRAW);
                gl!.drawArrays(gl!.LINE_STRIP, 0, nVerts);
              }
              floats = 0;
            };

            for (let k = 0; k < count; k++) {
              const idx = startIdx + k;
              const x = rb.getChannelValueAt(pair.xChannel, idx);
              const y = rb.getChannelValueAt(pair.yChannel, idx);
              if (!Number.isFinite(x) || !Number.isFinite(y)) {
                flush();
                continue;
              }
              const ageAlpha = cfg.fadeTrail ? 0.08 + 0.92 * (k * invCount) : 0.9;
              scratch[floats++] = x;
              scratch[floats++] = y;
              scratch[floats++] = ageAlpha;
              lastX = x;
              lastY = y;
            }
            flush();

            if (Number.isFinite(lastX) && Number.isFinite(lastY)) {
              const xName = st.channels[pair.xChannel]?.name || `CH${pair.xChannel + 1}`;
              const yName = st.channels[pair.yChannel]?.name || `CH${pair.yChannel + 1}`;
              heads.push({ label: `${xName}/${yName}`, color: pair.color, x: lastX, y: lastY });
            }
          }
          gl.disable(gl.BLEND);
        }
      }

      // 2D HUD Pass: Grid, axes, origin crosshair, glowing head markers (+ 2D fallback)
      hudCtx.save();
      hudCtx.scale(dpr, dpr);
      hudCtx.clearRect(0, 0, cssW, cssH);

      if (!gl || !glRes || contextLost) {
        hudCtx.fillStyle = isDark ? '#090b11' : '#ffffff';
        hudCtx.fillRect(0, 0, cssW, cssH);
      }

      const toPxX = (vx: number) => padLeft + ((vx - (cx - halfX)) / (2 * halfX)) * plotW;
      const toPxY = (vy: number) => padTop + (((cy + halfY) - vy) / (2 * halfY)) * plotH;

      const gridColor = isDark ? 'rgba(148,163,184,0.08)' : 'rgba(15,23,42,0.06)';
      const labelColor = isDark ? '#64748b' : '#64748b';
      hudCtx.font = '10px "JetBrains Mono", ui-monospace, monospace';
      hudCtx.strokeStyle = gridColor;
      hudCtx.fillStyle = labelColor;
      hudCtx.lineWidth = 1;

      const divs = 6;
      hudCtx.textAlign = 'right';
      hudCtx.textBaseline = 'middle';
      for (let d = 0; d <= divs; d++) {
        const frac = d / divs;
        const py = padTop + frac * plotH;
        const val = cy + halfY - frac * 2 * halfY;
        hudCtx.beginPath();
        hudCtx.moveTo(padLeft, Math.round(py) + 0.5);
        hudCtx.lineTo(padLeft + plotW, Math.round(py) + 0.5);
        hudCtx.stroke();
        hudCtx.fillText(fmtNum(val), padLeft - 6, py);
      }

      hudCtx.textAlign = 'center';
      hudCtx.textBaseline = 'top';
      for (let d = 0; d <= divs; d++) {
        const frac = d / divs;
        const px = padLeft + frac * plotW;
        const val = cx - halfX + frac * 2 * halfX;
        hudCtx.beginPath();
        hudCtx.moveTo(Math.round(px) + 0.5, padTop);
        hudCtx.lineTo(Math.round(px) + 0.5, padTop + plotH);
        hudCtx.stroke();
        hudCtx.fillText(fmtNum(val), px, padTop + plotH + 6);
      }

      // Origin axes lines if in view
      const ox = toPxX(0);
      const oy = toPxY(0);
      hudCtx.strokeStyle = isDark ? 'rgba(45,212,191,0.22)' : 'rgba(13,148,136,0.24)';
      hudCtx.setLineDash([4, 4]);
      if (ox >= padLeft && ox <= padLeft + plotW) {
        hudCtx.beginPath();
        hudCtx.moveTo(ox, padTop);
        hudCtx.lineTo(ox, padTop + plotH);
        hudCtx.stroke();
      }
      if (oy >= padTop && oy <= padTop + plotH) {
        hudCtx.beginPath();
        hudCtx.moveTo(padLeft, oy);
        hudCtx.lineTo(padLeft + plotW, oy);
        hudCtx.stroke();
      }
      hudCtx.setLineDash([]);

      // Canvas 2D fallback trajectory when WebGL unavailable
      if ((!gl || !glRes || contextLost) && count > 1 && activePairs.length > 0) {
        hudCtx.save();
        hudCtx.beginPath();
        hudCtx.rect(padLeft, padTop, plotW, plotH);
        hudCtx.clip();
        for (const pair of activePairs) {
          hudCtx.strokeStyle = pair.color;
          hudCtx.lineWidth = 1.5;
          hudCtx.beginPath();
          let started = false;
          let lx = Number.NaN;
          let ly = Number.NaN;
          for (let k = 0; k < count; k++) {
            const idx = startIdx + k;
            const x = rb.getChannelValueAt(pair.xChannel, idx);
            const y = rb.getChannelValueAt(pair.yChannel, idx);
            if (!Number.isFinite(x) || !Number.isFinite(y)) {
              started = false;
              continue;
            }
            const px = toPxX(x);
            const py = toPxY(y);
            if (!started) {
              hudCtx.moveTo(px, py);
              started = true;
            } else {
              hudCtx.lineTo(px, py);
            }
            lx = x;
            ly = y;
          }
          hudCtx.stroke();
          if (Number.isFinite(lx) && Number.isFinite(ly)) {
            const xName = st.channels[pair.xChannel]?.name || `CH${pair.xChannel + 1}`;
            const yName = st.channels[pair.yChannel]?.name || `CH${pair.yChannel + 1}`;
            heads.push({ label: `${xName}/${yName}`, color: pair.color, x: lx, y: ly });
          }
        }
        hudCtx.restore();
      }

      // Highlight glowing head dot for each active pair
      for (const h of heads) {
        const px = toPxX(h.x);
        const py = toPxY(h.y);
        if (px < padLeft || px > padLeft + plotW || py < padTop || py > padTop + plotH) continue;
        hudCtx.beginPath();
        hudCtx.arc(px, py, 7, 0, Math.PI * 2);
        hudCtx.fillStyle = `${h.color}38`;
        hudCtx.fill();
        hudCtx.beginPath();
        hudCtx.arc(px, py, 3.2, 0, Math.PI * 2);
        hudCtx.fillStyle = '#ffffff';
        hudCtx.fill();
        hudCtx.strokeStyle = h.color;
        hudCtx.lineWidth = 1.6;
        hudCtx.stroke();
      }

      hudCtx.strokeStyle = isDark ? 'rgba(255,255,255,0.08)' : 'rgba(15,23,42,0.1)';
      hudCtx.lineWidth = 1;
      hudCtx.strokeRect(padLeft + 0.5, padTop + 0.5, plotW - 1, plotH - 1);
      hudCtx.restore();

      if (nowMs - lastHudMs > 80) {
        setHeadReadout(heads);
        lastHudMs = nowMs;
      }
    };

    const onVisibility = () => {
      if (document.visibilityState === 'hidden') {
        if (rafId) {
          cancelAnimationFrame(rafId);
          rafId = 0;
        }
      } else if (!rafId) {
        viewRef.current.dirty = true;
        rafId = requestAnimationFrame(renderFrame);
      }
    };
    document.addEventListener('visibilitychange', onVisibility);

    rafId = requestAnimationFrame(renderFrame);
    return () => {
      if (rafId) cancelAnimationFrame(rafId);
      ro.disconnect();
      document.removeEventListener('visibilitychange', onVisibility);
      glCanvas.removeEventListener('webglcontextlost', onContextLost);
      glCanvas.removeEventListener('webglcontextrestored', onContextRestored);
    };
  }, []);

  const handleReset = () => {
    viewRef.current.cx = 0;
    viewRef.current.cy = 0;
    viewRef.current.halfX = 1.5;
    viewRef.current.halfY = 1.5;
    updateXyConfig({ autoFit: true });
    viewRef.current.dirty = true;
  };

  const handleWheel = (e: React.WheelEvent<HTMLCanvasElement>) => {
    e.preventDefault();
    const factor = e.deltaY > 0 ? 1.15 : 0.87;
    viewRef.current.halfX *= factor;
    viewRef.current.halfY *= factor;
    if (xyConfig.autoFit) updateXyConfig({ autoFit: false });
    viewRef.current.dirty = true;
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    e.currentTarget.setPointerCapture(e.pointerId);
    viewRef.current.dragging = true;
    viewRef.current.dragStartX = e.clientX;
    viewRef.current.dragStartY = e.clientY;
    viewRef.current.dragCx = viewRef.current.cx;
    viewRef.current.dragCy = viewRef.current.cy;
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!viewRef.current.dragging || !wrapperRef.current) return;
    const dx = e.clientX - viewRef.current.dragStartX;
    const dy = e.clientY - viewRef.current.dragStartY;
    const plotW = Math.max(20, wrapperRef.current.clientWidth - 64);
    const plotH = Math.max(20, wrapperRef.current.clientHeight - 40);
    const aspect = plotW / plotH;
    const effectiveHx = xyConfig.lockAspect1To1 ? viewRef.current.halfY * aspect : viewRef.current.halfX;
    viewRef.current.cx = viewRef.current.dragCx - (dx / plotW) * 2 * effectiveHx;
    viewRef.current.cy = viewRef.current.dragCy + (dy / plotH) * 2 * viewRef.current.halfY;
    if (xyConfig.autoFit) updateXyConfig({ autoFit: false });
    viewRef.current.dirty = true;
  };

  const handlePointerUp = () => {
    viewRef.current.dragging = false;
  };

  const chOptions = Array.from(
    { length: Math.max(channels.length, appController.ringBuffer.channelCount, 2) },
    (_, idx) => ({
      value: idx,
      label: channels[idx]?.name || `CH${idx + 1}`,
    })
  );

  const headerActions = (
    <>
      <button
        type="button"
        onClick={() => updateXyConfig({ lockAspect1To1: !xyConfig.lockAspect1To1 })}
        title="1:1 Aspect Lock"
        className={`inst-pill ${xyConfig.lockAspect1To1 ? 'inst-pill-active' : ''}`}
      >
        {xyConfig.lockAspect1To1 ? <Lock className="w-3 h-3" /> : <Unlock className="w-3 h-3" />}
        <span>1:1</span>
      </button>
      <button
        type="button"
        onClick={() => updateXyConfig({ autoFit: !xyConfig.autoFit })}
        className={`inst-pill ${xyConfig.autoFit ? 'inst-pill-active' : ''}`}
      >
        {t.xy.autoFit}
      </button>
      <button
        type="button"
        onClick={() => setConfigOpen((v) => !v)}
        className={`inst-pill ${configOpen ? 'inst-pill-active' : ''}`}
      >
        <Settings2 className="w-3 h-3" />
        <span>{t.xy.pairs}</span>
      </button>
      <button type="button" onClick={handleReset} title={t.plot.resetView} className="inst-pill px-1.5">
        <RotateCcw className="w-3.5 h-3.5" />
      </button>
    </>
  );

  return (
    <SubWindowShell panelId="xy" title={t.xy.title} accentColor="teal" headerActions={headerActions}>
      <div ref={wrapperRef} className="flex-1 min-h-0 w-full relative select-none">
        <canvas ref={glCanvasRef} className="absolute inset-0 w-full h-full block pointer-events-none" />
        <canvas
          ref={hudCanvasRef}
          onWheel={handleWheel}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onDoubleClick={handleReset}
          className="absolute inset-0 w-full h-full block cursor-grab active:cursor-grabbing"
        />

        {/* Real-time Coordinate HUD */}
        {headReadout.length > 0 && (
          <div className="absolute top-2 left-2 flex flex-col gap-1 pointer-events-none max-w-[calc(100%-16px)]">
            {headReadout.map((h) => (
              <div
                key={h.label}
                className="inline-flex items-center gap-2 px-2 py-0.5 rounded-md bg-slate-950/75 backdrop-blur-sm border border-white/10 text-[10px] font-mono text-slate-100 tabular-nums"
              >
                <span className="w-1.5 h-1.5 rounded-full" style={{ backgroundColor: h.color }} />
                <span className="text-slate-400">{h.label}</span>
                <span>({h.x.toFixed(3)}, {h.y.toFixed(3)})</span>
              </div>
            ))}
          </div>
        )}

        {/* Config Popover */}
        {configOpen && (
          <div className="absolute top-2.5 right-2.5 w-72 p-3 rounded-xl shadow-2xl border border-[var(--border-control)] bg-[var(--bg-card)]/95 backdrop-blur-md z-20 space-y-3 text-xs">
            <div className="space-y-1.5">
              <div className="flex items-center justify-between text-[11px]">
                <span className="font-semibold text-[var(--text-primary)]">{t.xy.trailLength}</span>
                <input
                  type="number"
                  min={32}
                  max={100000}
                  value={xyConfig.trailLength}
                  onChange={(e) => updateXyConfig({ trailLength: Number(e.target.value) })}
                  className="inst-input h-6 w-20 px-1.5 text-[11px] font-mono text-right"
                />
              </div>
              <input
                type="range"
                min={32}
                max={20000}
                step={32}
                value={Math.min(20000, xyConfig.trailLength)}
                onChange={(e) => updateXyConfig({ trailLength: Number(e.target.value) })}
                className="w-full accent-teal-400 cursor-pointer"
              />
            </div>

            <label className="flex items-center justify-between text-[11px] cursor-pointer">
              <span className="text-[var(--text-secondary)]">{t.xy.fadeTrail}</span>
              <input
                type="checkbox"
                checked={xyConfig.fadeTrail}
                onChange={(e) => updateXyConfig({ fadeTrail: e.target.checked })}
                className="accent-teal-400"
              />
            </label>

            <div className="space-y-1.5 pt-1 border-t border-[var(--border-card)]">
              <div className="flex items-center justify-between">
                <span className="text-[11px] font-semibold text-[var(--text-primary)]">
                  {t.xy.pairs}
                </span>
                <button
                  type="button"
                  onClick={() => addXyPair(0, Math.min(chOptions.length - 1, xyConfig.pairs.length + 1))}
                  className="inst-pill h-5 px-1.5 text-[10px]"
                >
                  <Plus className="w-3 h-3" />
                  <span>{t.xy.addPair}</span>
                </button>
              </div>
              <div className="space-y-1.5 max-h-40 overflow-y-auto pr-0.5">
                {xyConfig.pairs.map((p) => (
                  <div key={p.id} className="flex items-center gap-1.5">
                    <input
                      type="checkbox"
                      checked={p.enabled}
                      onChange={(e) => updateXyPair(p.id, { enabled: e.target.checked })}
                      className="accent-teal-400 shrink-0"
                    />
                    <button
                      type="button"
                      onClick={() => {
                        const curIdx = SERIES_PALETTE.indexOf(p.color as (typeof SERIES_PALETTE)[number]);
                        updateXyPair(p.id, {
                          color: SERIES_PALETTE[(curIdx + 1) % SERIES_PALETTE.length],
                        });
                      }}
                      className="w-3 h-3 rounded-full shrink-0 cursor-pointer border border-white/20"
                      style={{ backgroundColor: p.color }}
                    />
                    <div className="flex-1 min-w-0">
                      <CustomSelect
                        size="sm"
                        mono
                        value={p.xChannel}
                        options={chOptions}
                        onChange={(v) => updateXyPair(p.id, { xChannel: v })}
                      />
                    </div>
                    <span className="text-[10px] text-[var(--text-muted)]">vs</span>
                    <div className="flex-1 min-w-0">
                      <CustomSelect
                        size="sm"
                        mono
                        value={p.yChannel}
                        options={chOptions}
                        onChange={(v) => updateXyPair(p.id, { yChannel: v })}
                      />
                    </div>
                    {xyConfig.pairs.length > 1 && (
                      <button
                        type="button"
                        onClick={() => removeXyPair(p.id)}
                        className="text-[var(--text-muted)] hover:text-rose-400 cursor-pointer shrink-0"
                      >
                        <Trash2 className="w-3 h-3" />
                      </button>
                    )}
                  </div>
                ))}
              </div>
            </div>
          </div>
        )}
      </div>
    </SubWindowShell>
  );
};
