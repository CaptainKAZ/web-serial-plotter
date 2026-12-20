import React, { useEffect, useRef, useState } from 'react';
import { RotateCcw, Settings2 } from 'lucide-react';
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import type { QuaternionMapping } from '@plotter/core';
import { appController } from '../../controller';
import { useAppStore, useT } from '../../store/useAppStore';
import { CustomSelect } from '../common/CustomSelect';
import { SubWindowShell } from '../layout/SubWindowShell';
import { ARES_LOGO_LAYERS, type VectorShapeDef } from './aresLogoShapes';

const DEFAULT_CAM_POS = new THREE.Vector3(-1.55, 1.35, 5.15);
const MAX_TRAIL_CAPACITY = 100_000;
const MAX_TRIADS_CAPACITY = 120;
const TRIAD_AXIS_LEN = 0.18;
const NORMALIZE_HALF_SPAN = 1.15;

// Harmonious primary body colors: pearl titanium in dark mode, refined cool slate-blue titanium in light mode
const DARK_PRIMARY_HEX = '#f1f5f9';
const LIGHT_PRIMARY_HEX = '#5b6b82';

// Trail gradient: teal (#2dd4bf) -> orange (#fb923c)
const TRAIL_START_R = 0x2d / 255;
const TRAIL_START_G = 0xd4 / 255;
const TRAIL_START_B = 0xbf / 255;
const TRAIL_END_R = 0xfb / 255;
const TRAIL_END_G = 0x92 / 255;
const TRAIL_END_B = 0x3c / 255;

// Triad local basis colors: +X #fb7185, +Y #34d399, +Z #38bdf8
const AXIS_X_R = 0xfb / 255;
const AXIS_X_G = 0x71 / 255;
const AXIS_X_B = 0x85 / 255;
const AXIS_Y_R = 0x34 / 255;
const AXIS_Y_G = 0xd3 / 255;
const AXIS_Y_B = 0x99 / 255;
const AXIS_Z_R = 0x38 / 255;
const AXIS_Z_G = 0xbd / 255;
const AXIS_Z_B = 0xf8 / 255;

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

interface DraftQuatState {
  rotationMode: 'quat' | 'euler';
  wChannel: number;
  xChannel: number;
  yChannel: number;
  zChannel: number;
  rollChannel: number;
  pitchChannel: number;
  yawChannel: number;
  eulerUnit: 'deg' | 'rad';
  posXChannel: number;
  posYChannel: number;
  posZChannel: number;
  trailLength: number;
  showTriads: boolean;
  maxTriads: number;
  autoNormalizePos: boolean;
}

function toDraft(m: QuaternionMapping): DraftQuatState {
  return {
    rotationMode: m.rotationMode === 'euler' ? 'euler' : 'quat',
    wChannel: m.wChannel ?? 0,
    xChannel: m.xChannel ?? 1,
    yChannel: m.yChannel ?? 2,
    zChannel: m.zChannel ?? 3,
    rollChannel: m.rollChannel ?? -1,
    pitchChannel: m.pitchChannel ?? -1,
    yawChannel: m.yawChannel ?? 3,
    eulerUnit: m.eulerUnit === 'deg' ? 'deg' : 'rad',
    posXChannel: m.posXChannel ?? -1,
    posYChannel: m.posYChannel ?? -1,
    posZChannel: m.posZChannel ?? -1,
    trailLength: Math.max(64, Math.min(MAX_TRAIL_CAPACITY, Math.floor(m.trailLength ?? 3000))),
    showTriads: m.showTriads !== false,
    maxTriads: Math.max(8, Math.min(MAX_TRIADS_CAPACITY, Math.floor(m.maxTriads ?? 24))),
    autoNormalizePos: m.autoNormalizePos !== false,
  };
}

function hasAnyPositionChannel(
  m: Pick<QuaternionMapping, 'posXChannel' | 'posYChannel' | 'posZChannel'>
): boolean {
  return (m.posXChannel ?? -1) >= 0 || (m.posYChannel ?? -1) >= 0 || (m.posZChannel ?? -1) >= 0;
}

function formatCompactPos(v: number): string {
  const abs = Math.abs(v);
  if (abs >= 100) return v.toFixed(0);
  if (abs >= 10) return v.toFixed(1);
  return v.toFixed(2);
}

function sampleRotationIntoQuat(
  rb: typeof appController.ringBuffer,
  sampleIdx: number,
  map: QuaternionMapping,
  eulerTmp: THREE.Euler,
  outQuat: THREE.Quaternion
): boolean {
  const mode = map.rotationMode === 'euler' ? 'euler' : 'quat';
  if (mode === 'euler') {
    const rCh = map.rollChannel ?? -1;
    const pCh = map.pitchChannel ?? -1;
    const yCh = map.yawChannel ?? -1;
    const rRaw = rCh >= 0 && rCh < rb.channelCount ? rb.getChannelValueAt(rCh, sampleIdx) : 0;
    const pRaw = pCh >= 0 && pCh < rb.channelCount ? rb.getChannelValueAt(pCh, sampleIdx) : 0;
    const yRaw = yCh >= 0 && yCh < rb.channelCount ? rb.getChannelValueAt(yCh, sampleIdx) : 0;
    if (!Number.isFinite(rRaw) || !Number.isFinite(pRaw) || !Number.isFinite(yRaw)) {
      return false;
    }
    const scale = map.eulerUnit === 'deg' ? Math.PI / 180 : 1;
    eulerTmp.set(rRaw * scale, pRaw * scale, yRaw * scale, 'ZYX');
    outQuat.setFromEuler(eulerTmp);
    return true;
  }

  const maxCh = Math.max(map.wChannel, map.xChannel, map.yChannel, map.zChannel);
  if (
    map.wChannel < 0 ||
    map.xChannel < 0 ||
    map.yChannel < 0 ||
    map.zChannel < 0 ||
    rb.channelCount <= maxCh
  ) {
    return false;
  }
  const qw = rb.getChannelValueAt(map.wChannel, sampleIdx);
  const qx = rb.getChannelValueAt(map.xChannel, sampleIdx);
  const qy = rb.getChannelValueAt(map.yChannel, sampleIdx);
  const qz = rb.getChannelValueAt(map.zChannel, sampleIdx);
  if (
    !Number.isFinite(qw) ||
    !Number.isFinite(qx) ||
    !Number.isFinite(qy) ||
    !Number.isFinite(qz)
  ) {
    return false;
  }
  const normSq = qw * qw + qx * qx + qy * qy + qz * qz;
  if (normSq <= 1e-8) return false;
  const invNorm = 1 / Math.sqrt(normSq);
  outQuat.set(qx * invNorm, qy * invNorm, qz * invNorm, qw * invNorm);
  return true;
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
  const [draftMap, setDraftMap] = useState<DraftQuatState>(() => toDraft(quatMapping));
  const [hudState, setHudState] = useState<{
    roll: number;
    pitch: number;
    yaw: number;
    px: number;
    py: number;
    pz: number;
    hasPos: boolean;
  }>({
    roll: 0,
    pitch: 0,
    yaw: 0,
    px: 0,
    py: 0,
    pz: 0,
    hasPos: false,
  });
  const identityResetRef = useRef(false);

  // Sync draft selections when opening mapping popover
  useEffect(() => {
    if (configOpen) {
      setDraftMap(toDraft(quatMapping));
    }
  }, [configOpen, quatMapping]);

  // Reset readout & smoothly return 3D block to neutral pose when unbound
  useEffect(() => {
    if (!quatMapping.enabled) {
      setHudState({ roll: 0, pitch: 0, yaw: 0, px: 0, py: 0, pz: 0, hasPos: false });
      identityResetRef.current = true;
    }
    dirtyRef.current = true;
  }, [quatMapping]);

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
    controls.minDistance = 1.5;
    controls.maxDistance = 14;
    controls.addEventListener('change', () => {
      dirtyRef.current = true;
    });
    controlsRef.current = controls;

    // Soft Hemisphere sky/ground global illumination eliminates harsh dead-black shadow faces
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

    // Pure Attitude reference: compass ring + polar grid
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

    const polarGrid = new THREE.PolarGridHelper(1.75, 8, 3, 48, 0x64748b, 0x94a3b8);
    polarGrid.position.y = -0.955;
    (polarGrid.material as THREE.Material).transparent = true;
    (polarGrid.material as THREE.Material).opacity = 0.22;
    scene.add(polarGrid);

    // 6D Pose reference: 2.6 × 2.6 × 2.6 translucent wireframe box + floor grid
    const gridBox3d = new THREE.Group();
    const boxGeo = new THREE.BoxGeometry(2.6, 2.6, 2.6);
    const boxEdges = new THREE.EdgesGeometry(boxGeo);
    const boxMat = new THREE.LineBasicMaterial({
      color: 0x475569,
      transparent: true,
      opacity: 0.34,
    });
    const boxLines = new THREE.LineSegments(boxEdges, boxMat);
    gridBox3d.add(boxLines);

    const floorGrid = new THREE.GridHelper(2.6, 8, 0x2dd4bf, 0x334155);
    floorGrid.position.y = -1.3;
    (floorGrid.material as THREE.Material).transparent = true;
    (floorGrid.material as THREE.Material).opacity = 0.24;
    gridBox3d.add(floorGrid);

    const worldAxes = new THREE.AxesHelper(1.4);
    gridBox3d.add(worldAxes);
    gridBox3d.visible = false;
    scene.add(gridBox3d);

    // Pre-allocated zero-GC 6D trajectory line (teal -> orange gradient)
    const trailPositions = new Float32Array(MAX_TRAIL_CAPACITY * 3);
    const trailColors = new Float32Array(MAX_TRAIL_CAPACITY * 3);
    const sampleBufIdx = new Int32Array(MAX_TRAIL_CAPACITY);
    const trailPosAttr = new THREE.BufferAttribute(trailPositions, 3);
    const trailColAttr = new THREE.BufferAttribute(trailColors, 3);
    trailPosAttr.setUsage(THREE.DynamicDrawUsage);
    trailColAttr.setUsage(THREE.DynamicDrawUsage);

    const trailGeo = new THREE.BufferGeometry();
    trailGeo.setAttribute('position', trailPosAttr);
    trailGeo.setAttribute('color', trailColAttr);
    trailGeo.setDrawRange(0, 0);

    const trailMat = new THREE.LineBasicMaterial({
      vertexColors: true,
      transparent: true,
      opacity: 0.95,
    });
    const trailLine = new THREE.Line(trailGeo, trailMat);
    trailLine.frustumCulled = false;
    trailLine.visible = false;
    scene.add(trailLine);

    // Pre-allocated zero-GC historical pose triads (120 * 6 vertices)
    const triadPositions = new Float32Array(MAX_TRIADS_CAPACITY * 6 * 3);
    const triadColors = new Float32Array(MAX_TRIADS_CAPACITY * 6 * 3);
    for (let i = 0; i < MAX_TRIADS_CAPACITY; i++) {
      const b = i * 18;
      // +X segment (red)
      triadColors[b] = AXIS_X_R;
      triadColors[b + 1] = AXIS_X_G;
      triadColors[b + 2] = AXIS_X_B;
      triadColors[b + 3] = AXIS_X_R;
      triadColors[b + 4] = AXIS_X_G;
      triadColors[b + 5] = AXIS_X_B;
      // +Y segment (green)
      triadColors[b + 6] = AXIS_Y_R;
      triadColors[b + 7] = AXIS_Y_G;
      triadColors[b + 8] = AXIS_Y_B;
      triadColors[b + 9] = AXIS_Y_R;
      triadColors[b + 10] = AXIS_Y_G;
      triadColors[b + 11] = AXIS_Y_B;
      // +Z segment (blue)
      triadColors[b + 12] = AXIS_Z_R;
      triadColors[b + 13] = AXIS_Z_G;
      triadColors[b + 14] = AXIS_Z_B;
      triadColors[b + 15] = AXIS_Z_R;
      triadColors[b + 16] = AXIS_Z_G;
      triadColors[b + 17] = AXIS_Z_B;
    }
    const triadPosAttr = new THREE.BufferAttribute(triadPositions, 3);
    const triadColAttr = new THREE.BufferAttribute(triadColors, 3);
    triadPosAttr.setUsage(THREE.DynamicDrawUsage);

    const triadGeo = new THREE.BufferGeometry();
    triadGeo.setAttribute('position', triadPosAttr);
    triadGeo.setAttribute('color', triadColAttr);
    triadGeo.setDrawRange(0, 0);

    const triadMat = new THREE.LineBasicMaterial({
      vertexColors: true,
      transparent: true,
      opacity: 0.9,
    });
    const triadSegments = new THREE.LineSegments(triadGeo, triadMat);
    triadSegments.frustumCulled = false;
    triadSegments.visible = false;
    scene.add(triadSegments);

    // 3D ARES Emblem rigid body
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

    // Reusable scratch math objects (zero GC in animation loop)
    const targetQuat = new THREE.Quaternion();
    const tmpQuat = new THREE.Quaternion();
    const latestNormalizedPos = new THREE.Vector3();
    const basisX = new THREE.Vector3();
    const basisY = new THREE.Vector3();
    const basisZ = new THREE.Vector3();
    const eulerTmp = new THREE.Euler(0, 0, 0, 'ZYX');

    let lastUiUpdateMs = 0;
    let lastDataSeq = -1;
    let lastMapSig = '';
    let rafId = 0;
    let disposed = false;

    const animate = (nowMs: number) => {
      if (disposed || document.visibilityState === 'hidden') {
        rafId = 0;
        return;
      }
      rafId = requestAnimationFrame(animate);

      const rb = appController.ringBuffer;
      const st = useAppStore.getState();
      const map = st.quatMapping;
      const hasPos = hasAnyPositionChannel(map);
      const isPose6d = map.enabled && hasPos;
      const mapSig = `${map.enabled ? 1 : 0}|${map.rotationMode ?? 'quat'}|${map.wChannel},${map.xChannel},${map.yChannel},${map.zChannel}|${map.rollChannel ?? -1},${map.pitchChannel ?? -1},${map.yawChannel ?? 3}|${map.eulerUnit ?? 'rad'}|${map.posXChannel ?? -1},${map.posYChannel ?? -1},${map.posZChannel ?? -1}|${map.trailLength ?? 3000}|${map.showTriads !== false ? 1 : 0}|${map.maxTriads ?? 24}|${map.autoNormalizePos !== false ? 1 : 0}`;

      // Toggle pure-attitude vs 6D pose visuals without rebuilding renderer
      compassRing.visible = !isPose6d;
      polarGrid.visible = !isPose6d;
      gridBox3d.visible = isPose6d;
      emblemGroup.scale.setScalar(isPose6d ? 0.24 : 1.0);

      const needRecompute = rb.writeSequence !== lastDataSeq || mapSig !== lastMapSig;

      if (!map.enabled) {
        trailLine.visible = false;
        triadSegments.visible = false;
        trailGeo.setDrawRange(0, 0);
        triadGeo.setDrawRange(0, 0);
        bodyPivot.position.set(0, 0, 0);
        if (identityResetRef.current || mapSig !== lastMapSig) {
          targetQuat.set(0, 0, 0, 1);
          identityResetRef.current = false;
          dirtyRef.current = true;
        }
        lastDataSeq = rb.writeSequence;
        lastMapSig = mapSig;
      } else if (needRecompute) {
        lastDataSeq = rb.writeSequence;
        lastMapSig = mapSig;
        dirtyRef.current = true;

        if (!hasPos) {
          // Pure 3D Attitude mode
          trailLine.visible = false;
          triadSegments.visible = false;
          trailGeo.setDrawRange(0, 0);
          triadGeo.setDrawRange(0, 0);
          bodyPivot.position.set(0, 0, 0);

          if (rb.length > 0) {
            const ok = sampleRotationIntoQuat(rb, rb.length - 1, map, eulerTmp, targetQuat);
            if (ok && nowMs - lastUiUpdateMs > 100) {
              eulerTmp.setFromQuaternion(targetQuat, 'ZYX');
              setHudState({
                roll: (eulerTmp.x * 180) / Math.PI,
                pitch: (eulerTmp.y * 180) / Math.PI,
                yaw: (eulerTmp.z * 180) / Math.PI,
                px: 0,
                py: 0,
                pz: 0,
                hasPos: false,
              });
              lastUiUpdateMs = nowMs;
            }
          }
        } else {
          // 6D Pose Trajectory mode
          const posXCh = map.posXChannel ?? -1;
          const posYCh = map.posYChannel ?? -1;
          const posZCh = map.posZChannel ?? -1;
          const cap = Math.max(
            64,
            Math.min(MAX_TRAIL_CAPACITY, Math.floor(map.trailLength ?? 3000))
          );
          const maxTriads = Math.max(
            8,
            Math.min(MAX_TRIADS_CAPACITY, Math.floor(map.maxTriads ?? 24))
          );
          const autoNorm = map.autoNormalizePos !== false;
          const showTriads = map.showTriads !== false;

          const startIdx = Math.max(0, rb.length - cap);
          let writeCount = 0;
          let minX = Number.POSITIVE_INFINITY;
          let maxX = Number.NEGATIVE_INFINITY;
          let minY = Number.POSITIVE_INFINITY;
          let maxY = Number.NEGATIVE_INFINITY;
          let minZ = Number.POSITIVE_INFINITY;
          let maxZ = Number.NEGATIVE_INFINITY;

          for (let i = startIdx; i < rb.length; i++) {
            const x = posXCh >= 0 && posXCh < rb.channelCount ? rb.getChannelValueAt(posXCh, i) : 0;
            const y = posYCh >= 0 && posYCh < rb.channelCount ? rb.getChannelValueAt(posYCh, i) : 0;
            const z = posZCh >= 0 && posZCh < rb.channelCount ? rb.getChannelValueAt(posZCh, i) : 0;
            if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) continue;
            const base = writeCount * 3;
            trailPositions[base] = x;
            trailPositions[base + 1] = y;
            trailPositions[base + 2] = z;
            sampleBufIdx[writeCount] = i;
            if (x < minX) minX = x;
            if (x > maxX) maxX = x;
            if (y < minY) minY = y;
            if (y > maxY) maxY = y;
            if (z < minZ) minZ = z;
            if (z > maxZ) maxZ = z;
            writeCount++;
          }

          if (writeCount > 0) {
            const lastRawX = trailPositions[(writeCount - 1) * 3];
            const lastRawY = trailPositions[(writeCount - 1) * 3 + 1];
            const lastRawZ = trailPositions[(writeCount - 1) * 3 + 2];

            if (autoNorm) {
              const cx = (minX + maxX) * 0.5;
              const cy = (minY + maxY) * 0.5;
              const cz = (minZ + maxZ) * 0.5;
              const maxSpan = Math.max(1e-5, maxX - minX, maxY - minY, maxZ - minZ);
              const scale = (NORMALIZE_HALF_SPAN * 2) / maxSpan;
              for (let k = 0; k < writeCount; k++) {
                const b = k * 3;
                trailPositions[b] = (trailPositions[b] - cx) * scale;
                trailPositions[b + 1] = (trailPositions[b + 1] - cy) * scale;
                trailPositions[b + 2] = (trailPositions[b + 2] - cz) * scale;
              }
            }

            // Teal -> Orange gradient vertex colors
            const invW = 1 / Math.max(1, writeCount - 1);
            for (let k = 0; k < writeCount; k++) {
              const frac = k * invW;
              const b = k * 3;
              trailColors[b] = TRAIL_START_R + (TRAIL_END_R - TRAIL_START_R) * frac;
              trailColors[b + 1] = TRAIL_START_G + (TRAIL_END_G - TRAIL_START_G) * frac;
              trailColors[b + 2] = TRAIL_START_B + (TRAIL_END_B - TRAIL_START_B) * frac;
            }

            trailPosAttr.needsUpdate = true;
            trailColAttr.needsUpdate = true;
            trailGeo.setDrawRange(0, writeCount);
            trailLine.visible = true;

            // Sample historical pose triads into single zero-GC LineSegments buffer
            if (showTriads) {
              const step = Math.max(1, Math.floor(writeCount / maxTriads));
              let triadCount = 0;
              for (let k = 0; k < writeCount && triadCount < MAX_TRIADS_CAPACITY; k += step) {
                const rbIdx = sampleBufIdx[k];
                const rotOk = sampleRotationIntoQuat(rb, rbIdx, map, eulerTmp, tmpQuat);
                if (!rotOk) {
                  tmpQuat.set(0, 0, 0, 1);
                }
                const pb = k * 3;
                const ox = trailPositions[pb];
                const oy = trailPositions[pb + 1];
                const oz = trailPositions[pb + 2];

                basisX.set(TRIAD_AXIS_LEN, 0, 0).applyQuaternion(tmpQuat);
                basisY.set(0, TRIAD_AXIS_LEN, 0).applyQuaternion(tmpQuat);
                basisZ.set(0, 0, TRIAD_AXIS_LEN).applyQuaternion(tmpQuat);

                const tb = triadCount * 18;
                // +X
                triadPositions[tb] = ox;
                triadPositions[tb + 1] = oy;
                triadPositions[tb + 2] = oz;
                triadPositions[tb + 3] = ox + basisX.x;
                triadPositions[tb + 4] = oy + basisX.y;
                triadPositions[tb + 5] = oz + basisX.z;
                // +Y
                triadPositions[tb + 6] = ox;
                triadPositions[tb + 7] = oy;
                triadPositions[tb + 8] = oz;
                triadPositions[tb + 9] = ox + basisY.x;
                triadPositions[tb + 10] = oy + basisY.y;
                triadPositions[tb + 11] = oz + basisY.z;
                // +Z
                triadPositions[tb + 12] = ox;
                triadPositions[tb + 13] = oy;
                triadPositions[tb + 14] = oz;
                triadPositions[tb + 15] = ox + basisZ.x;
                triadPositions[tb + 16] = oy + basisZ.y;
                triadPositions[tb + 17] = oz + basisZ.z;
                triadCount++;
              }
              triadPosAttr.needsUpdate = true;
              triadGeo.setDrawRange(0, triadCount * 6);
              triadSegments.visible = triadCount > 0;
            } else {
              triadGeo.setDrawRange(0, 0);
              triadSegments.visible = false;
            }

            // Head ARES rigid body follows latest normalized pose
            const hb = (writeCount - 1) * 3;
            latestNormalizedPos.set(
              trailPositions[hb],
              trailPositions[hb + 1],
              trailPositions[hb + 2]
            );
            bodyPivot.position.copy(latestNormalizedPos);

            const headRbIdx = sampleBufIdx[writeCount - 1];
            const rotOk = sampleRotationIntoQuat(rb, headRbIdx, map, eulerTmp, targetQuat);
            if (!rotOk) {
              targetQuat.set(0, 0, 0, 1);
            }

            if (nowMs - lastUiUpdateMs > 100) {
              eulerTmp.setFromQuaternion(targetQuat, 'ZYX');
              setHudState({
                roll: (eulerTmp.x * 180) / Math.PI,
                pitch: (eulerTmp.y * 180) / Math.PI,
                yaw: (eulerTmp.z * 180) / Math.PI,
                px: lastRawX,
                py: lastRawY,
                pz: lastRawZ,
                hasPos: true,
              });
              lastUiUpdateMs = nowMs;
            }
          } else {
            trailGeo.setDrawRange(0, 0);
            triadGeo.setDrawRange(0, 0);
            trailLine.visible = false;
            triadSegments.visible = false;
            bodyPivot.position.set(0, 0, 0);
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

    const onVisChange = () => {
      if (document.visibilityState === 'hidden') {
        if (rafId) {
          cancelAnimationFrame(rafId);
          rafId = 0;
        }
      } else if (!disposed && !rafId) {
        dirtyRef.current = true;
        rafId = requestAnimationFrame(animate);
      }
    };
    const onCtxLost = (ev: Event) => {
      ev.preventDefault();
    };
    const onCtxRestored = () => {
      dirtyRef.current = true;
    };

    document.addEventListener('visibilitychange', onVisChange);
    renderer.domElement.addEventListener('webglcontextlost', onCtxLost);
    renderer.domElement.addEventListener('webglcontextrestored', onCtxRestored);

    rafId = requestAnimationFrame(animate);

    const ro = new ResizeObserver(() => {
      if (!el || disposed) return;
      const w = Math.max(1, el.clientWidth);
      const h = Math.max(1, el.clientHeight);
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
      renderer.setSize(w, h);
      dirtyRef.current = true;
    });
    ro.observe(el);

    return () => {
      disposed = true;
      if (rafId) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      }
      document.removeEventListener('visibilitychange', onVisChange);
      renderer.domElement.removeEventListener('webglcontextlost', onCtxLost);
      renderer.domElement.removeEventListener('webglcontextrestored', onCtxRestored);
      ro.disconnect();
      controls.dispose();
      ringGeo.dispose();
      ringMat.dispose();
      boxGeo.dispose();
      boxEdges.dispose();
      boxMat.dispose();
      trailGeo.dispose();
      trailMat.dispose();
      triadGeo.dispose();
      triadMat.dispose();
      primaryMat.dispose();
      tealMat.dispose();
      orangeMat.dispose();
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

  const hasEnoughQuatChannels = channels.length >= 4;
  const chSelectOptions = channels.map((c) => ({
    value: c.index,
    label: `#${c.index + 1} ${c.name}`,
  }));
  const optionalChOptions = [{ value: -1, label: t.quat.unsetZero }, ...chSelectOptions];

  const isQuatMode = draftMap.rotationMode === 'quat';
  const uniqueSelectedQuatCount = new Set([
    draftMap.wChannel,
    draftMap.xChannel,
    draftMap.yChannel,
    draftMap.zChannel,
  ]).size;
  const hasQuatDuplicates = uniqueSelectedQuatCount < 4;
  const hasDraftPos = hasAnyPositionChannel(draftMap);
  const hasValidEulerAxis =
    (draftMap.rollChannel >= 0 && draftMap.rollChannel < channels.length) ||
    (draftMap.pitchChannel >= 0 && draftMap.pitchChannel < channels.length) ||
    (draftMap.yawChannel >= 0 && draftMap.yawChannel < channels.length);

  const canConfirmBinding = isQuatMode
    ? hasEnoughQuatChannels &&
      !hasQuatDuplicates &&
      [draftMap.wChannel, draftMap.xChannel, draftMap.yChannel, draftMap.zChannel].every(
        (idx) => idx >= 0 && idx < channels.length
      )
    : hasValidEulerAxis || hasDraftPos;

  const activeHasPos = hasAnyPositionChannel(quatMapping);
  const modePillLabel = activeHasPos
    ? '6D'
    : quatMapping.rotationMode === 'euler'
      ? 'RPY'
      : 'WXYZ';

  const headerActions = (
    <>
      <button
        type="button"
        onClick={() => setConfigOpen((v) => !v)}
        className={`inst-pill ${
          quatMapping.enabled ? 'inst-pill-active' : configOpen ? 'inst-pill-orange' : ''
        }`}
      >
        <Settings2 className="w-3 h-3" />
        <span>{modePillLabel}</span>
      </button>
      <button
        type="button"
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
          <div className="absolute top-2 left-2 flex items-center gap-2 px-2 py-0.5 rounded-md bg-slate-900/75 backdrop-blur-md border border-white/10 text-[10px] font-mono text-slate-100 tabular-nums pointer-events-none whitespace-nowrap max-w-[calc(100%-16px)] overflow-hidden text-ellipsis">
            {activeHasPos || hudState.hasPos ? (
              <>
                <span className="text-teal-300">
                  P({formatCompactPos(hudState.px)}, {formatCompactPos(hudState.py)},{' '}
                  {formatCompactPos(hudState.pz)})
                </span>
                <span className="text-white/30">·</span>
                <span>
                  <span className="text-slate-400">RPY(</span>
                  <span className="text-rose-400">{hudState.roll.toFixed(1)}°</span>
                  <span className="text-slate-400">, </span>
                  <span className="text-emerald-400">{hudState.pitch.toFixed(1)}°</span>
                  <span className="text-slate-400">, </span>
                  <span className="text-sky-400">{hudState.yaw.toFixed(1)}°</span>
                  <span className="text-slate-400">)</span>
                </span>
              </>
            ) : (
              <>
                <span>
                  <span className="text-rose-400">R </span>
                  {hudState.roll.toFixed(1)}°
                </span>
                <span>
                  <span className="text-emerald-400">P </span>
                  {hudState.pitch.toFixed(1)}°
                </span>
                <span>
                  <span className="text-sky-400">Y </span>
                  {hudState.yaw.toFixed(1)}°
                </span>
              </>
            )}
          </div>
        ) : (
          <button
            type="button"
            onClick={() => setConfigOpen(true)}
            className="absolute top-2 left-2 px-2 py-0.5 rounded-md bg-slate-900/70 hover:bg-slate-900/85 backdrop-blur-md border border-white/10 text-[10px] text-slate-200 whitespace-nowrap transition-colors cursor-pointer"
          >
            {t.quat.unmappedHint}
          </button>
        )}

        <div className="absolute bottom-2 right-2 flex items-center gap-2 px-2 py-0.5 rounded-md bg-slate-900/70 backdrop-blur-xs border border-white/10 text-[10px] font-mono text-slate-200 pointer-events-none whitespace-nowrap">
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
          <div className="absolute inset-y-2 right-2 w-72 max-w-[calc(100%-16px)] max-h-[calc(100%-16px)] overflow-y-auto p-2.5 rounded-xl shadow-2xl border border-[var(--border-control)] bg-[var(--bg-card)]/95 backdrop-blur-md z-20 space-y-2 flex flex-col">
            {/* Rotation Mode Segmented Switch */}
            <div className="grid grid-cols-2 gap-1 p-0.5 rounded-lg bg-[var(--bg-inset)] border border-[var(--border-control)]">
              <button
                type="button"
                onClick={() => setDraftMap((prev) => ({ ...prev, rotationMode: 'quat' }))}
                className={`h-6 rounded-md text-[10px] font-semibold transition-colors cursor-pointer ${
                  isQuatMode
                    ? 'bg-teal-400 text-slate-950'
                    : 'text-[var(--text-muted)] hover:text-[var(--text-primary)]'
                }`}
              >
                {t.quat.modeQuat}
              </button>
              <button
                type="button"
                onClick={() => setDraftMap((prev) => ({ ...prev, rotationMode: 'euler' }))}
                className={`h-6 rounded-md text-[10px] font-semibold transition-colors cursor-pointer ${
                  !isQuatMode
                    ? 'bg-teal-400 text-slate-950'
                    : 'text-[var(--text-muted)] hover:text-[var(--text-primary)]'
                }`}
              >
                {t.quat.modeEuler}
              </button>
            </div>

            {isQuatMode ? (
              <div>
                <p className="text-[10px] font-semibold mb-1.5 text-[var(--text-secondary)]">
                  {t.quat.selectPrompt}
                </p>
                {!hasEnoughQuatChannels ? (
                  <div className="py-2.5 px-2 rounded-lg bg-[var(--bg-inset)] text-[11px] text-amber-400 text-center">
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
                    {hasQuatDuplicates && (
                      <p className="mt-1.5 text-[10px] text-rose-400">{t.quat.duplicateError}</p>
                    )}
                  </>
                )}
              </div>
            ) : (
              <div className="space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[10px] font-semibold text-[var(--text-secondary)]">
                    {t.quat.eulerUnit}
                  </span>
                  <div className="inline-flex rounded-md overflow-hidden border border-[var(--border-control)] bg-[var(--bg-inset)]">
                    {(['rad', 'deg'] as const).map((u) => (
                      <button
                        key={u}
                        type="button"
                        onClick={() => setDraftMap((prev) => ({ ...prev, eulerUnit: u }))}
                        className={`px-2 h-5 text-[10px] font-mono cursor-pointer transition-colors ${
                          draftMap.eulerUnit === u
                            ? 'bg-orange-400 text-slate-950 font-semibold'
                            : 'text-[var(--text-muted)] hover:text-[var(--text-primary)]'
                        }`}
                      >
                        {u}
                      </button>
                    ))}
                  </div>
                </div>
                <div className="grid grid-cols-3 gap-1.5 text-xs">
                  {(
                    [
                      ['Roll', 'rollChannel'],
                      ['Pitch', 'pitchChannel'],
                      ['Yaw', 'yawChannel'],
                    ] as const
                  ).map(([label, field]) => (
                    <div key={field} className="space-y-1 min-w-0">
                      <span className="text-[10px] font-mono text-[var(--text-muted)] block">
                        {label}
                      </span>
                      <CustomSelect
                        size="sm"
                        mono
                        value={draftMap[field]}
                        options={optionalChOptions}
                        onChange={(v) => setDraftMap((prev) => ({ ...prev, [field]: v }))}
                      />
                    </div>
                  ))}
                </div>
                {!hasValidEulerAxis && !hasDraftPos && (
                  <p className="text-[10px] text-amber-400">{t.quat.needOneAxis}</p>
                )}
              </div>
            )}

            {/* Optional 6D Position Channels */}
            <div className="pt-2 border-t border-[var(--border-control)] space-y-2">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[10px] font-semibold text-[var(--text-secondary)] leading-tight">
                  {t.quat.posSectionTitle}
                </span>
                <button
                  type="button"
                  onClick={() =>
                    setDraftMap((prev) => ({
                      ...prev,
                      posXChannel: -1,
                      posYChannel: -1,
                      posZChannel: -1,
                    }))
                  }
                  disabled={!hasDraftPos}
                  className="px-1.5 h-5 rounded text-[10px] font-medium bg-[var(--bg-inset)] hover:bg-[var(--bg-hover)] text-[var(--text-secondary)] border border-[var(--border-control)] disabled:opacity-35 disabled:cursor-not-allowed shrink-0 cursor-pointer"
                >
                  {t.quat.clearXyz}
                </button>
              </div>

              <div className="grid grid-cols-3 gap-1.5 text-xs">
                {(
                  [
                    ['Pos X', 'posXChannel'],
                    ['Pos Y', 'posYChannel'],
                    ['Pos Z', 'posZChannel'],
                  ] as const
                ).map(([label, field]) => (
                  <div key={field} className="space-y-1 min-w-0">
                    <span className="text-[10px] font-mono text-[var(--text-muted)] block">
                      {label}
                    </span>
                    <CustomSelect
                      size="sm"
                      mono
                      value={draftMap[field]}
                      options={optionalChOptions}
                      onChange={(v) => setDraftMap((prev) => ({ ...prev, [field]: v }))}
                    />
                  </div>
                ))}
              </div>

              {hasDraftPos && (
                <div className="pt-1.5 space-y-1.5 text-[10px]">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[var(--text-muted)] whitespace-nowrap">
                      {t.quat.trailLength}
                    </span>
                    <input
                      type="number"
                      min={64}
                      max={MAX_TRAIL_CAPACITY}
                      step={100}
                      value={draftMap.trailLength}
                      onChange={(e) => {
                        const raw = Number(e.target.value);
                        if (Number.isFinite(raw)) {
                          setDraftMap((prev) => ({
                            ...prev,
                            trailLength: Math.max(64, Math.min(MAX_TRAIL_CAPACITY, Math.floor(raw))),
                          }));
                        }
                      }}
                      className="w-20 h-6 px-1.5 rounded-md bg-[var(--bg-inset)] border border-[var(--border-control)] text-[10px] font-mono text-right text-[var(--text-primary)] tabular-nums"
                    />
                  </div>

                  <div className="flex items-center justify-between gap-2">
                    <label className="inline-flex items-center gap-1.5 text-[var(--text-secondary)] cursor-pointer select-none">
                      <input
                        type="checkbox"
                        checked={draftMap.showTriads}
                        onChange={(e) =>
                          setDraftMap((prev) => ({ ...prev, showTriads: e.target.checked }))
                        }
                        className="accent-teal-400"
                      />
                      <span>{t.quat.showTriads}</span>
                    </label>
                    <input
                      type="number"
                      min={8}
                      max={MAX_TRIADS_CAPACITY}
                      step={1}
                      disabled={!draftMap.showTriads}
                      value={draftMap.maxTriads}
                      onChange={(e) => {
                        const raw = Number(e.target.value);
                        if (Number.isFinite(raw)) {
                          setDraftMap((prev) => ({
                            ...prev,
                            maxTriads: Math.max(8, Math.min(MAX_TRIADS_CAPACITY, Math.floor(raw))),
                          }));
                        }
                      }}
                      className="w-14 h-6 px-1.5 rounded-md bg-[var(--bg-inset)] border border-[var(--border-control)] text-[10px] font-mono text-right text-[var(--text-primary)] tabular-nums disabled:opacity-40"
                    />
                  </div>

                  <div className="flex items-center justify-between gap-2">
                    <label className="inline-flex items-center gap-1.5 text-[var(--text-secondary)] cursor-pointer select-none">
                      <input
                        type="checkbox"
                        checked={draftMap.autoNormalizePos}
                        onChange={(e) =>
                          setDraftMap((prev) => ({ ...prev, autoNormalizePos: e.target.checked }))
                        }
                        className="accent-teal-400"
                      />
                      <span>{t.quat.autoNormalize}</span>
                    </label>
                  </div>
                </div>
              )}
            </div>

            <div className="pt-1 flex items-center gap-1.5">
              <button
                type="button"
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
