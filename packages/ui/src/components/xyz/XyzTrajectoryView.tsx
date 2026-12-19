import React, { useEffect, useRef, useState } from 'react';
import { Grid3x3, RotateCcw, Settings2 } from 'lucide-react';
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { appController } from '../../controller';
import { useAppStore, useT } from '../../store/useAppStore';
import { CustomSelect } from '../common/CustomSelect';
import { SubWindowShell } from '../layout/SubWindowShell';

const MAX_TRAIL_CAPACITY = 100_000;
const DEFAULT_CAM_POS = new THREE.Vector3(3.2, 2.5, 3.8);

export const XyzTrajectoryView: React.FC = () => {
  const t = useT();
  const theme = useAppStore((s) => s.theme);
  const channels = useAppStore((s) => s.channels);
  const xyzConfig = useAppStore((s) => s.xyzConfig);
  const bufferedPoints = useAppStore((s) => s.bufferedPoints);
  const updateXyzConfig = useAppStore((s) => s.updateXyzConfig);

  const containerRef = useRef<HTMLDivElement | null>(null);
  const sceneRef = useRef<THREE.Scene | null>(null);
  const cameraRef = useRef<THREE.PerspectiveCamera | null>(null);
  const controlsRef = useRef<OrbitControls | null>(null);
  const gridBoxRef = useRef<THREE.Group | null>(null);
  const dirtyRef = useRef(true);

  const [configOpen, setConfigOpen] = useState(false);
  const [headPos, setHeadPos] = useState<{ x: number; y: number; z: number } | null>(null);

  useEffect(() => {
    if (sceneRef.current) {
      sceneRef.current.background = new THREE.Color(theme === 'dark' ? '#090b11' : '#f4f7fb');
    }
    dirtyRef.current = true;
  }, [theme]);

  useEffect(() => {
    if (gridBoxRef.current) {
      gridBoxRef.current.visible = xyzConfig.showGridBox;
    }
    dirtyRef.current = true;
  }, [xyzConfig, bufferedPoints]);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    const isDark = useAppStore.getState().theme === 'dark';
    const scene = new THREE.Scene();
    scene.background = new THREE.Color(isDark ? '#090b11' : '#f4f7fb');
    sceneRef.current = scene;

    const camera = new THREE.PerspectiveCamera(
      45,
      Math.max(1, el.clientWidth) / Math.max(1, el.clientHeight),
      0.01,
      500
    );
    camera.position.copy(DEFAULT_CAM_POS);
    cameraRef.current = camera;

    let renderer: THREE.WebGLRenderer;
    try {
      renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
    } catch {
      return;
    }
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.setSize(el.clientWidth, el.clientHeight);
    el.appendChild(renderer.domElement);

    const onContextLost = (ev: Event) => {
      ev.preventDefault();
    };
    const onContextRestored = () => {
      dirtyRef.current = true;
    };
    renderer.domElement.addEventListener('webglcontextlost', onContextLost);
    renderer.domElement.addEventListener('webglcontextrestored', onContextRestored);

    const controls = new OrbitControls(camera, renderer.domElement);
    controls.enableDamping = true;
    controls.dampingFactor = 0.08;
    controls.addEventListener('change', () => {
      dirtyRef.current = true;
    });
    controlsRef.current = controls;

    // Reference 3D Grid Box & Axes
    const gridGroup = new THREE.Group();
    const boxGeo = new THREE.BoxGeometry(2.4, 2.4, 2.4);
    const boxEdges = new THREE.EdgesGeometry(boxGeo);
    const boxLine = new THREE.LineSegments(
      boxEdges,
      new THREE.LineBasicMaterial({ color: 0x475569, transparent: true, opacity: 0.35 })
    );
    gridGroup.add(boxLine);

    const floorGrid = new THREE.GridHelper(2.4, 8, 0x2dd4bf, 0x334155);
    floorGrid.position.y = -1.2;
    (floorGrid.material as THREE.Material).transparent = true;
    (floorGrid.material as THREE.Material).opacity = 0.25;
    gridGroup.add(floorGrid);

    const axesHelper = new THREE.AxesHelper(1.45);
    gridGroup.add(axesHelper);

    gridGroup.visible = useAppStore.getState().xyzConfig.showGridBox;
    scene.add(gridGroup);
    gridBoxRef.current = gridGroup;

    // Zero-GC pre-allocated BufferAttribute + setDrawRange(0, count)
    const positions = new Float32Array(MAX_TRAIL_CAPACITY * 3);
    const colors = new Float32Array(MAX_TRAIL_CAPACITY * 3);
    const posAttr = new THREE.BufferAttribute(positions, 3);
    const colAttr = new THREE.BufferAttribute(colors, 3);
    posAttr.setUsage(THREE.DynamicDrawUsage);
    colAttr.setUsage(THREE.DynamicDrawUsage);

    const trailGeo = new THREE.BufferGeometry();
    trailGeo.setAttribute('position', posAttr);
    trailGeo.setAttribute('color', colAttr);
    trailGeo.setDrawRange(0, 0);

    const trailMat = new THREE.LineBasicMaterial({
      vertexColors: true,
      transparent: true,
      opacity: 0.95,
    });
    const trailLine = new THREE.Line(trailGeo, trailMat);
    trailLine.frustumCulled = false;
    scene.add(trailLine);

    // Glowing Head Sphere
    const headCore = new THREE.Mesh(
      new THREE.SphereGeometry(0.055, 16, 16),
      new THREE.MeshBasicMaterial({ color: 0xffffff })
    );
    const headHalo = new THREE.Mesh(
      new THREE.SphereGeometry(0.11, 16, 16),
      new THREE.MeshBasicMaterial({
        color: 0x2dd4bf,
        transparent: true,
        opacity: 0.35,
      })
    );
    headCore.add(headHalo);
    headCore.visible = false;
    scene.add(headCore);

    const resize = () => {
      const w = Math.max(1, el.clientWidth);
      const h = Math.max(1, el.clientHeight);
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
      renderer.setSize(w, h);
      dirtyRef.current = true;
    };
    const ro = new ResizeObserver(resize);
    ro.observe(el);

    let rafId = 0;
    let lastSeq = -1;
    let lastHudMs = 0;

    const animate = (nowMs: number) => {
      if (document.visibilityState === 'hidden') {
        rafId = 0;
        return;
      }
      rafId = requestAnimationFrame(animate);

      const rb = appController.ringBuffer;
      const curSeq = rb.writeSequence;
      const controlsMoved = controls.update();

      if (curSeq === lastSeq && !dirtyRef.current && !controlsMoved) {
        return;
      }
      lastSeq = curSeq;
      dirtyRef.current = false;

      const cfg = useAppStore.getState().xyzConfig;
      const { xChannel, yChannel, zChannel, trailLength, autoNormalize } = cfg;
      const hasAllCh =
        xChannel < rb.channelCount &&
        yChannel < rb.channelCount &&
        zChannel < rb.channelCount;

      if (rb.length > 0 && hasAllCh) {
        const cap = Math.max(32, Math.min(MAX_TRAIL_CAPACITY, trailLength));
        const startIdx = Math.max(0, rb.length - cap);
        const rawCount = rb.length - startIdx;

        // First pass: bounding box for normalization
        let minX = Number.POSITIVE_INFINITY, maxX = Number.NEGATIVE_INFINITY;
        let minY = Number.POSITIVE_INFINITY, maxY = Number.NEGATIVE_INFINITY;
        let minZ = Number.POSITIVE_INFINITY, maxZ = Number.NEGATIVE_INFINITY;
        let writeCount = 0;

        for (let i = startIdx; i < rb.length; i++) {
          const x = rb.getChannelValueAt(xChannel, i);
          const y = rb.getChannelValueAt(yChannel, i);
          const z = rb.getChannelValueAt(zChannel, i);
          if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) continue;
          const base = writeCount * 3;
          positions[base] = x;
          positions[base + 1] = y;
          positions[base + 2] = z;
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
          if (y < minY) minY = y;
          if (y > maxY) maxY = y;
          if (z < minZ) minZ = z;
          if (z > maxZ) maxZ = z;
          writeCount++;
        }

        if (writeCount > 0) {
          const lastRawX = positions[(writeCount - 1) * 3];
          const lastRawY = positions[(writeCount - 1) * 3 + 1];
          const lastRawZ = positions[(writeCount - 1) * 3 + 2];

          if (autoNormalize) {
            const cx = (minX + maxX) * 0.5;
            const cy = (minY + maxY) * 0.5;
            const cz = (minZ + maxZ) * 0.5;
            const maxSpan = Math.max(1e-5, maxX - minX, maxY - minY, maxZ - minZ);
            const scale = 2.0 / maxSpan;
            for (let k = 0; k < writeCount; k++) {
              const b = k * 3;
              positions[b] = (positions[b] - cx) * scale;
              positions[b + 1] = (positions[b + 1] - cy) * scale;
              positions[b + 2] = (positions[b + 2] - cz) * scale;
            }
          }

          // Trail gradient color (old: slate-indigo -> head: bright teal)
          const invW = 1 / Math.max(1, writeCount - 1);
          for (let k = 0; k < writeCount; k++) {
            const tVal = k * invW;
            const b = k * 3;
            colors[b] = 0.08 + 0.1 * tVal;
            colors[b + 1] = 0.18 + 0.65 * tVal;
            colors[b + 2] = 0.35 + 0.4 * tVal;
          }

          posAttr.needsUpdate = true;
          colAttr.needsUpdate = true;
          trailGeo.setDrawRange(0, writeCount);

          const hb = (writeCount - 1) * 3;
          headCore.position.set(positions[hb], positions[hb + 1], positions[hb + 2]);
          headCore.visible = true;

          if (nowMs - lastHudMs > 90) {
            setHeadPos({ x: lastRawX, y: lastRawY, z: lastRawZ });
            lastHudMs = nowMs;
          }
        } else {
          trailGeo.setDrawRange(0, 0);
          headCore.visible = false;
        }
        void rawCount;
      } else {
        trailGeo.setDrawRange(0, 0);
        headCore.visible = false;
      }

      renderer.render(scene, camera);
    };

    const onVisibility = () => {
      if (document.visibilityState === 'hidden') {
        if (rafId) {
          cancelAnimationFrame(rafId);
          rafId = 0;
        }
      } else if (!rafId) {
        dirtyRef.current = true;
        rafId = requestAnimationFrame(animate);
      }
    };
    document.addEventListener('visibilitychange', onVisibility);

    rafId = requestAnimationFrame(animate);
    return () => {
      if (rafId) cancelAnimationFrame(rafId);
      ro.disconnect();
      document.removeEventListener('visibilitychange', onVisibility);
      renderer.domElement.removeEventListener('webglcontextlost', onContextLost);
      renderer.domElement.removeEventListener('webglcontextrestored', onContextRestored);
      controls.dispose();
      trailGeo.dispose();
      trailMat.dispose();
      boxGeo.dispose();
      boxEdges.dispose();
      renderer.dispose();
      if (renderer.domElement.parentNode === el) {
        el.removeChild(renderer.domElement);
      }
    };
  }, []);

  const handleResetCamera = () => {
    if (cameraRef.current && controlsRef.current) {
      cameraRef.current.position.copy(DEFAULT_CAM_POS);
      controlsRef.current.target.set(0, 0, 0);
      controlsRef.current.update();
      dirtyRef.current = true;
    }
  };

  const chOptions = Array.from(
    { length: Math.max(channels.length, appController.ringBuffer.channelCount, 3) },
    (_, idx) => ({
      value: idx,
      label: channels[idx]?.name || `CH${idx + 1}`,
    })
  );

  const headerActions = (
    <>
      <button
        type="button"
        onClick={() => updateXyzConfig({ showGridBox: !xyzConfig.showGridBox })}
        className={`inst-pill ${xyzConfig.showGridBox ? 'inst-pill-active' : ''}`}
      >
        <Grid3x3 className="w-3 h-3" />
        <span>{t.xyz.gridBox}</span>
      </button>
      <button
        type="button"
        onClick={() => updateXyzConfig({ autoNormalize: !xyzConfig.autoNormalize })}
        className={`inst-pill ${xyzConfig.autoNormalize ? 'inst-pill-active' : ''}`}
      >
        {t.xyz.normalize}
      </button>
      <button
        type="button"
        onClick={() => setConfigOpen((v) => !v)}
        className={`inst-pill ${configOpen ? 'inst-pill-active' : ''}`}
      >
        <Settings2 className="w-3 h-3" />
        <span>XYZ</span>
      </button>
      <button type="button" onClick={handleResetCamera} title={t.quat.resetCamera} className="inst-pill px-1.5">
        <RotateCcw className="w-3.5 h-3.5" />
      </button>
    </>
  );

  return (
    <SubWindowShell panelId="xyz" title={t.xyz.title} accentColor="orange" headerActions={headerActions}>
      <div ref={containerRef} className="flex-1 min-h-0 w-full relative">
        {headPos && (
          <div className="absolute top-2 left-2 px-2 py-0.5 rounded-md bg-slate-950/75 backdrop-blur-md border border-white/10 text-[10px] font-mono text-slate-100 tabular-nums pointer-events-none flex items-center gap-2 whitespace-nowrap max-w-[calc(100%-16px)] overflow-hidden">
            <span><span className="text-rose-400">X </span>{headPos.x.toFixed(3)}</span>
            <span><span className="text-emerald-400">Y </span>{headPos.y.toFixed(3)}</span>
            <span><span className="text-sky-400">Z </span>{headPos.z.toFixed(3)}</span>
          </div>
        )}

        {configOpen && (
          <div className="absolute top-2.5 right-2.5 w-60 p-3 rounded-xl shadow-2xl border border-[var(--border-control)] bg-[var(--bg-card)]/95 backdrop-blur-md z-20 space-y-2.5 text-xs">
            <div className="grid grid-cols-3 gap-1.5">
              {(
                [
                  ['X', 'xChannel'],
                  ['Y', 'yChannel'],
                  ['Z', 'zChannel'],
                ] as const
              ).map(([label, field]) => (
                <div key={label} className="space-y-1 min-w-0">
                  <span className="text-[10px] font-mono text-[var(--text-muted)] block">{label}</span>
                  <CustomSelect
                    size="sm"
                    mono
                    value={xyzConfig[field]}
                    options={chOptions}
                    onChange={(v) => updateXyzConfig({ [field]: v })}
                  />
                </div>
              ))}
            </div>

            <div className="space-y-1">
              <div className="flex items-center justify-between text-[11px]">
                <span className="text-[var(--text-secondary)]">{t.xyz.trailLength}</span>
                <input
                  type="number"
                  min={32}
                  max={MAX_TRAIL_CAPACITY}
                  value={xyzConfig.trailLength}
                  onChange={(e) => updateXyzConfig({ trailLength: Number(e.target.value) })}
                  className="inst-input h-6 w-20 px-1.5 text-[11px] font-mono text-right"
                />
              </div>
              <input
                type="range"
                min={32}
                max={30000}
                step={32}
                value={Math.min(30000, xyzConfig.trailLength)}
                onChange={(e) => updateXyzConfig({ trailLength: Number(e.target.value) })}
                className="w-full accent-orange-400 cursor-pointer"
              />
            </div>
          </div>
        )}
      </div>
    </SubWindowShell>
  );
};
