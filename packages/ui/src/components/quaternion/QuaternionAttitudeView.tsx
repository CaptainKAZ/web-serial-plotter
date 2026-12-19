import React, { useEffect, useRef, useState } from 'react';
import { RotateCcw, Settings2 } from 'lucide-react';
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { appController } from '../../controller';
import { useAppStore, useT } from '../../store/useAppStore';
import { CustomSelect } from '../common/CustomSelect';
import { SubWindowShell } from '../layout/SubWindowShell';
import { ARES_LOGO_LAYERS, type VectorShapeDef } from './aresLogoShapes';

const DEFAULT_CAM_POS = new THREE.Vector3(-1.55, 1.35, 5.15);

// Harmonious primary body colors: pearl titanium in dark mode, refined cool slate-blue titanium in light mode (no dead black!)
const DARK_PRIMARY_HEX = '#f1f5f9';
const LIGHT_PRIMARY_HEX = '#5b6b82';

function buildExtrudedLayerMesh(
  defs: VectorShapeDef[],
  material: THREE.Material,
  depth: number
): THREE.Group {
  const group = new THREE.Group();
  const extrudeSettings: THREE.ExtrudeGeometryOptions = {
    depth,
    bevelEnabled: true,
    bevelThickness: 0.036,
    bevelSize: 0.022,
    bevelSegments: 4,
    curveSegments: 4,
  };

  for (const def of defs) {
    if (def.outer.length < 3) continue;
    const shape = new THREE.Shape();
    shape.moveTo(def.outer[0][0], def.outer[0][1]);
    for (let i = 1; i < def.outer.length; i++) {
      shape.lineTo(def.outer[i][0], def.outer[i][1]);
    }
    shape.closePath();

    for (const h of def.holes) {
      if (h.length < 3) continue;
      const holePath = new THREE.Path();
      holePath.moveTo(h[0][0], h[0][1]);
      for (let i = 1; i < h.length; i++) {
        holePath.lineTo(h[i][0], h[i][1]);
      }
      holePath.closePath();
      shape.holes.push(holePath);
    }

    const geom = new THREE.ExtrudeGeometry(shape, extrudeSettings);
    geom.translate(0, 0, -depth / 2);
    const mesh = new THREE.Mesh(geom, material);
    group.add(mesh);
  }
  return group;
}

function createSleekAxis(
  dir: THREE.Vector3,
  length: number,
  colorHex: number
): THREE.ArrowHelper {
  return new THREE.ArrowHelper(
    dir.clone().normalize(),
    new THREE.Vector3(0, 0, 0),
    length,
    colorHex,
    0.18,
    0.085
  );
}

export const QuaternionAttitudeView: React.FC = () => {
  const t = useT();
  const theme = useAppStore((s) => s.theme);
  const channels = useAppStore((s) => s.channels);
  const quatMapping = useAppStore((s) => s.quatMapping);
  const updateQuatMapping = useAppStore((s) => s.updateQuatMapping);

  const containerRef = useRef<HTMLDivElement | null>(null);
  const primaryMatRef = useRef<THREE.MeshStandardMaterial | null>(null);
  const sceneRef = useRef<THREE.Scene | null>(null);
  const cameraRef = useRef<THREE.PerspectiveCamera | null>(null);
  const controlsRef = useRef<OrbitControls | null>(null);
  const dirtyRef = useRef(true);

  const [configOpen, setConfigOpen] = useState(false);
  const [draftMap, setDraftMap] = useState({
    wChannel: quatMapping.wChannel,
    xChannel: quatMapping.xChannel,
    yChannel: quatMapping.yChannel,
    zChannel: quatMapping.zChannel,
  });
  const [eulerDeg, setEulerDeg] = useState<{ roll: number; pitch: number; yaw: number }>({
    roll: 0,
    pitch: 0,
    yaw: 0,
  });
  const identityResetRef = useRef(false);

  // Sync draft selections when opening mapping popover
  useEffect(() => {
    if (configOpen) {
      setDraftMap({
        wChannel: quatMapping.wChannel,
        xChannel: quatMapping.xChannel,
        yChannel: quatMapping.yChannel,
        zChannel: quatMapping.zChannel,
      });
    }
  }, [configOpen, quatMapping.wChannel, quatMapping.xChannel, quatMapping.yChannel, quatMapping.zChannel]);

  // Reset Euler readout & smoothly return 3D block to neutral pose when unbound
  useEffect(() => {
    if (!quatMapping.enabled) {
      setEulerDeg({ roll: 0, pitch: 0, yaw: 0 });
      identityResetRef.current = true;
      dirtyRef.current = true;
    }
  }, [quatMapping.enabled]);

  useEffect(() => {
    if (primaryMatRef.current) {
      primaryMatRef.current.color.set(theme === 'dark' ? DARK_PRIMARY_HEX : LIGHT_PRIMARY_HEX);
      primaryMatRef.current.needsUpdate = true;
    }
    if (sceneRef.current) {
      sceneRef.current.background = new THREE.Color(theme === 'dark' ? '#090b11' : '#f4f7fb');
    }
    dirtyRef.current = true;
  }, [theme]);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    const isDark = useAppStore.getState().theme === 'dark';
    const scene = new THREE.Scene();
    scene.background = new THREE.Color(isDark ? '#090b11' : '#f4f7fb');
    sceneRef.current = scene;

    const camera = new THREE.PerspectiveCamera(
      38,
      Math.max(1, el.clientWidth) / Math.max(1, el.clientHeight),
      0.1,
      100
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
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.18;
    el.appendChild(renderer.domElement);

    const controls = new OrbitControls(camera, renderer.domElement);
    controls.enableDamping = true;
    controls.dampingFactor = 0.08;
    controls.minDistance = 2.0;
    controls.maxDistance = 12;
    controls.addEventListener('change', () => {
      dirtyRef.current = true;
    });
    controlsRef.current = controls;

    // Soft Hemisphere sky/ground global illumination eliminates harsh dead-black shadow faces!
    const hemiLight = new THREE.HemisphereLight(0xffffff, 0x94a3b8, 1.35);
    hemiLight.position.set(0, 6, 0);
    scene.add(hemiLight);

    const keyLight = new THREE.DirectionalLight(0xffffff, 1.45);
    keyLight.position.set(4, 6, 5);
    scene.add(keyLight);

    const sideAccent = new THREE.DirectionalLight(0x2dd4bf, 0.7);
    sideAccent.position.set(-5, 2, 3);
    scene.add(sideAccent);

    const backRim = new THREE.DirectionalLight(0xfb923c, 0.5);
    backRim.position.set(3, -4, -4);
    scene.add(backRim);

    const ringGeo = new THREE.RingGeometry(1.75, 1.78, 64);
    const ringMat = new THREE.MeshBasicMaterial({
      color: 0x2dd4bf,
      side: THREE.DoubleSide,
      transparent: true,
      opacity: 0.25,
    });
    const compassRing = new THREE.Mesh(ringGeo, ringMat);
    compassRing.rotation.x = -Math.PI / 2;
    compassRing.position.y = -0.95;
    scene.add(compassRing);

    const grid = new THREE.PolarGridHelper(1.75, 8, 3, 48, 0x64748b, 0x94a3b8);
    grid.position.y = -0.955;
    (grid.material as THREE.Material).transparent = true;
    (grid.material as THREE.Material).opacity = 0.22;
    scene.add(grid);

    const bodyPivot = new THREE.Group();
    scene.add(bodyPivot);

    const primaryMat = new THREE.MeshStandardMaterial({
      color: isDark ? DARK_PRIMARY_HEX : LIGHT_PRIMARY_HEX,
      metalness: 0.16,
      roughness: 0.3,
    });
    primaryMatRef.current = primaryMat;

    const tealMat = new THREE.MeshStandardMaterial({
      color: '#26b7b5',
      metalness: 0.14,
      roughness: 0.26,
    });

    const orangeMat = new THREE.MeshStandardMaterial({
      color: '#f27d26',
      metalness: 0.14,
      roughness: 0.26,
    });

    const EXTRUDE_DEPTH = 0.52;
    const emblemGroup = new THREE.Group();
    emblemGroup.add(buildExtrudedLayerMesh(ARES_LOGO_LAYERS.primary, primaryMat, EXTRUDE_DEPTH));
    emblemGroup.add(buildExtrudedLayerMesh(ARES_LOGO_LAYERS.tealE, tealMat, EXTRUDE_DEPTH));
    emblemGroup.add(buildExtrudedLayerMesh(ARES_LOGO_LAYERS.orangeS, orangeMat, EXTRUDE_DEPTH));

    emblemGroup.add(createSleekAxis(new THREE.Vector3(1, 0, 0), 2.05, 0xfb7185));
    emblemGroup.add(createSleekAxis(new THREE.Vector3(0, 1, 0), 0.92, 0x34d399));
    emblemGroup.add(createSleekAxis(new THREE.Vector3(0, 0, 1), 0.98, 0x38bdf8));

    bodyPivot.add(emblemGroup);

    const targetQuat = new THREE.Quaternion();
    const eulerTmp = new THREE.Euler(0, 0, 0, 'ZYX');
    let lastUiUpdateMs = 0;
    let lastDataSeq = -1;
    let rafId = 0;

    const animate = (nowMs: number) => {
      if (document.visibilityState === 'hidden') {
        rafId = 0;
        return;
      }
      const onVisChange = () => {
      if (document.visibilityState === 'hidden') {
        if (rafId) {
          if (rafId) cancelAnimationFrame(rafId);
      document.removeEventListener('visibilitychange', onVisChange);
      renderer.domElement.removeEventListener('webglcontextlost', onCtxLost);
      renderer.domElement.removeEventListener('webglcontextrestored', onCtxRestored);
          rafId = 0;
        }
      } else if (!rafId) {
        dirtyRef.current = true;
        rafId = requestAnimationFrame(animate);
      }
    };
    const onCtxLost = (ev: Event) => ev.preventDefault();
    const onCtxRestored = () => {
      dirtyRef.current = true;
    };
    document.addEventListener('visibilitychange', onVisChange);
    renderer.domElement.addEventListener('webglcontextlost', onCtxLost);
    renderer.domElement.addEventListener('webglcontextrestored', onCtxRestored);

    rafId = requestAnimationFrame(animate);

      const rb = appController.ringBuffer;
      const st = useAppStore.getState();
      const map = st.quatMapping;

      if (!map.enabled) {
        if (identityResetRef.current) {
          targetQuat.set(0, 0, 0, 1);
          identityResetRef.current = false;
          dirtyRef.current = true;
        }
      } else if (
        rb.writeSequence !== lastDataSeq &&
        rb.length > 0 &&
        rb.channelCount > Math.max(map.wChannel, map.xChannel, map.yChannel, map.zChannel)
      ) {
        lastDataSeq = rb.writeSequence;
        const idx = rb.length - 1;
        const qw = rb.getChannelValueAt(map.wChannel, idx);
        const qx = rb.getChannelValueAt(map.xChannel, idx);
        const qy = rb.getChannelValueAt(map.yChannel, idx);
        const qz = rb.getChannelValueAt(map.zChannel, idx);

        if (
          Number.isFinite(qw) &&
          Number.isFinite(qx) &&
          Number.isFinite(qy) &&
          Number.isFinite(qz)
        ) {
          const normSq = qw * qw + qx * qx + qy * qy + qz * qz;
          if (normSq > 1e-8) {
            const invNorm = 1 / Math.sqrt(normSq);
            targetQuat.set(qx * invNorm, qy * invNorm, qz * invNorm, qw * invNorm);
            dirtyRef.current = true;

            if (nowMs - lastUiUpdateMs > 100) {
              eulerTmp.setFromQuaternion(targetQuat, 'ZYX');
              setEulerDeg({
                roll: (eulerTmp.x * 180) / Math.PI,
                pitch: (eulerTmp.y * 180) / Math.PI,
                yaw: (eulerTmp.z * 180) / Math.PI,
              });
              lastUiUpdateMs = nowMs;
            }
          }
        }
      }

      // Smooth slerp settling check
      if (bodyPivot.quaternion.angleTo(targetQuat) > 0.0005) {
        bodyPivot.quaternion.slerp(targetQuat, 0.35);
        dirtyRef.current = true;
      }

      const controlsChanged = controls.update();
      if (dirtyRef.current || controlsChanged) {
        renderer.render(scene, camera);
        dirtyRef.current = false;
      }
    };

    rafId = requestAnimationFrame(animate);

    const ro = new ResizeObserver(() => {
      if (!el) return;
      const w = Math.max(1, el.clientWidth);
      const h = Math.max(1, el.clientHeight);
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
      renderer.setSize(w, h);
      dirtyRef.current = true;
    });
    ro.observe(el);

    return () => {
      cancelAnimationFrame(rafId);
      ro.disconnect();
      controls.dispose();
      renderer.dispose();
      if (renderer.domElement.parentElement === el) {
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

  const hasEnoughChannels = channels.length >= 4;
  const chSelectOptions = channels.map((c) => ({
    value: c.index,
    label: `#${c.index + 1} ${c.name}`,
  }));

  const uniqueSelectedCount = new Set([
    draftMap.wChannel,
    draftMap.xChannel,
    draftMap.yChannel,
    draftMap.zChannel,
  ]).size;
  const hasDuplicates = uniqueSelectedCount < 4;
  const canConfirmBinding =
    hasEnoughChannels &&
    !hasDuplicates &&
    [draftMap.wChannel, draftMap.xChannel, draftMap.yChannel, draftMap.zChannel].every(
      (idx) => idx >= 0 && idx < channels.length
    );

  const headerActions = (
    <>
      <button
        onClick={() => setConfigOpen((v) => !v)}
        className={`inst-pill ${
          quatMapping.enabled ? 'inst-pill-active' : configOpen ? 'inst-pill-orange' : ''
        }`}
      >
        <Settings2 className="w-3 h-3" />
        <span>WXYZ</span>
      </button>
      <button
        onClick={handleResetCamera}
        title={t.quat.resetCamera}
        className="inst-pill px-1.5"
      >
        <RotateCcw className="w-3.5 h-3.5" />
      </button>
    </>
  );

  return (
    <SubWindowShell
      panelId="quat"
      title={t.quat.title}
      accentColor="orange"
      headerActions={headerActions}
    >
      <div ref={containerRef} className="flex-1 min-h-0 w-full relative">
        {quatMapping.enabled ? (
          <div className="absolute top-2.5 left-2.5 flex items-center gap-2.5 px-2.5 py-1 rounded-lg bg-slate-900/70 backdrop-blur-md border border-white/10 text-[11px] font-mono text-slate-100 tabular-nums pointer-events-none">
            <span>
              <span className="text-rose-400">R </span>
              {eulerDeg.roll.toFixed(1)}°
            </span>
            <span>
              <span className="text-emerald-400">P </span>
              {eulerDeg.pitch.toFixed(1)}°
            </span>
            <span>
              <span className="text-sky-400">Y </span>
              {eulerDeg.yaw.toFixed(1)}°
            </span>
          </div>
        ) : (
          <button
            type="button"
            onClick={() => setConfigOpen(true)}
            className="absolute top-2.5 left-2.5 px-2.5 py-1 rounded-lg bg-slate-900/65 hover:bg-slate-900/80 backdrop-blur-md border border-white/10 text-[11px] text-slate-200 transition-colors cursor-pointer"
          >
            {t.quat.unmappedHint}
          </button>
        )}

        <div className="absolute bottom-2.5 right-2.5 flex items-center gap-2.5 px-2.5 py-1 rounded-lg bg-slate-900/65 backdrop-blur-xs border border-white/10 text-[10px] font-mono text-slate-200 pointer-events-none">
          <span className="flex items-center gap-1">
            <span className="w-1.5 h-1.5 rounded-full bg-rose-400" />X
          </span>
          <span className="flex items-center gap-1">
            <span className="w-1.5 h-1.5 rounded-full bg-emerald-400" />Y
          </span>
          <span className="flex items-center gap-1">
            <span className="w-1.5 h-1.5 rounded-full bg-sky-400" />Z
          </span>
        </div>

        {configOpen && (
          <div className="absolute top-2.5 right-2.5 w-64 p-3 rounded-xl shadow-2xl border border-[var(--border-control)] bg-[var(--bg-card)]/95 backdrop-blur-md z-20">
            <p className="text-[11px] font-semibold mb-2 text-[var(--text-primary)]">
              {t.quat.selectPrompt}
            </p>

            {!hasEnoughChannels ? (
              <div className="py-3 px-2 rounded-lg bg-[var(--bg-inset)] text-[11px] text-amber-400 text-center">
                {t.quat.needFourChannels}
              </div>
            ) : (
              <>
                <div className="grid grid-cols-2 gap-2 text-xs">
                  {(
                    [
                      ['W', 'wChannel'],
                      ['X', 'xChannel'],
                      ['Y', 'yChannel'],
                      ['Z', 'zChannel'],
                    ] as const
                  ).map(([axis, field]) => (
                    <div key={axis} className="space-y-1 min-w-0">
                      <span className="text-[10px] font-mono text-[var(--text-muted)] block">
                        Quat {axis}
                      </span>
                      <CustomSelect
                        size="sm"
                        mono
                        value={draftMap[field]}
                        options={chSelectOptions}
                        onChange={(v) => setDraftMap((prev) => ({ ...prev, [field]: v }))}
                      />
                    </div>
                  ))}
                </div>

                {hasDuplicates && (
                  <p className="mt-2 text-[10px] text-rose-400">{t.quat.duplicateError}</p>
                )}
              </>
            )}

            <div className="mt-3 flex items-center gap-1.5">
              <button
                disabled={!canConfirmBinding}
                onClick={() => {
                  updateQuatMapping({ ...draftMap, enabled: true });
                  setConfigOpen(false);
                }}
                className="flex-1 h-7 rounded-lg bg-teal-400 hover:bg-teal-300 text-slate-950 font-semibold text-xs disabled:opacity-35 disabled:cursor-not-allowed cursor-pointer"
              >
                {t.quat.applyMapping}
              </button>

              {quatMapping.enabled && (
                <button
                  type="button"
                  onClick={() => {
                    updateQuatMapping({ enabled: false });
                    setConfigOpen(false);
                  }}
                  className="h-7 px-2.5 rounded-lg bg-rose-500/15 hover:bg-rose-500/25 text-rose-400 border border-rose-500/30 font-semibold text-xs cursor-pointer"
                >
                  {t.quat.unbindBtn}
                </button>
              )}
            </div>
          </div>
        )}
      </div>
    </SubWindowShell>
  );
};
