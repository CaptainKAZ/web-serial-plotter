import { describe, expect, it } from 'vitest';
import { enUS, zhCN } from '../../src/i18n/translations';
import { evaluateCaptureReadiness, useAppStore } from '../../src/store/useAppStore';
import { ARES_LOGO_LAYERS } from '../../src/components/quaternion/aresLogoShapes';

describe('i18n Bilingual Dictionary Parity & Persisted Store', () => {
  it('ensures zh-CN and en-US have 100% identical nested key structures with non-empty strings', () => {
    const sections = Object.keys(zhCN) as Array<keyof typeof zhCN>;
    expect(sections.sort()).toEqual(Object.keys(enUS).sort());

    for (const sec of sections) {
      const zhSec = zhCN[sec] as Record<string, string>;
      const enSec = enUS[sec] as Record<string, string>;
      expect(Object.keys(zhSec).sort()).toEqual(Object.keys(enSec).sort());
      for (const k of Object.keys(zhSec)) {
        expect(zhSec[k].length).toBeGreaterThan(0);
        expect(enSec[k].length).toBeGreaterThan(0);
      }
    }
  });

  it('toggles locale and theme and persists user settings into localStorage', () => {
    localStorage.clear();
    useAppStore.getState().setLocale('zh-CN');
    useAppStore.getState().toggleLocale();
    expect(useAppStore.getState().locale).toBe('en-US');

    useAppStore.getState().setDataSource('rtt');
    useAppStore.getState().updateRttConfig({ probeType: 'cmsis-dap', upChannel: 1 });

    const persistedRaw = localStorage.getItem('wsp.v2.settings');
    expect(persistedRaw).toBeTruthy();
    const parsed = JSON.parse(persistedRaw!);
    expect(parsed.state.locale).toBe('en-US');
    expect(parsed.state.dataSource).toBe('rtt');
    expect(parsed.state.rttConfig.probeType).toBe('cmsis-dap');
    expect(parsed.state.rttConfig.upChannel).toBe(1);
  });

  it('contains valid 3D extrudable vector contours for the ARES emblem', () => {
    expect(ARES_LOGO_LAYERS.primary.length).toBeGreaterThanOrEqual(2);
    expect(ARES_LOGO_LAYERS.tealE.length).toBe(2);
    expect(ARES_LOGO_LAYERS.orangeS.length).toBe(2);
  });

  it('supports independent sub-window toggle, float/dock switching, drag-swap, and layout reset', () => {
    useAppStore.getState().resetWorkspaceLayout();
    expect(useAppStore.getState().dockOrder).toEqual(['sidebar', 'plot', 'terminal', 'quat']);

    // Individually close & reopen sub-windows
    useAppStore.getState().togglePanelVisible('quat');
    expect(useAppStore.getState().panels.quat.visible).toBe(false);
    useAppStore.getState().togglePanelVisible('quat');
    expect(useAppStore.getState().panels.quat.visible).toBe(true);

    // Drag-to-swap docked panels
    useAppStore.getState().swapDockedPanels('terminal', 'quat');
    expect(useAppStore.getState().dockOrder).toEqual(['sidebar', 'plot', 'quat', 'terminal']);

    // Pop out into floating window & move/resize
    useAppStore.getState().togglePanelFloat('quat');
    expect(useAppStore.getState().panels.quat.mode).toBe('floating');
    useAppStore.getState().updatePanelFloatingRect('quat', { x: 200, y: 120, width: 420, height: 320 });
    expect(useAppStore.getState().panels.quat.floatingRect.x).toBe(200);

    // Reset back to default
    useAppStore.getState().resetWorkspaceLayout();
    expect(useAppStore.getState().panels.quat.mode).toBe('docked');
    expect(useAppStore.getState().dockOrder).toEqual(['sidebar', 'plot', 'terminal', 'quat']);
  });

  it('enforces strict capture readiness gating across SIM, UART, RTT, and AresPlot', () => {
    const baseSim = { numChannels: 4, frequencyHz: 1000, amplitude: 1, noiseLevel: 0.04 };

    // UART disconnected -> disabled
    expect(
      evaluateCaptureReadiness({
        isRecording: false,
        dataSource: 'webserial',
        isConnected: false,
        protocol: 'default',
        monitoredSlotsCount: 0,
        customParserCode: 'return { values: null, frameByteLength: 0 };',
        simConfig: baseSim,
        maxBufferPoints: 120000,
        locale: 'zh-CN',
      }).canToggle
    ).toBe(false);

    // RTT connected, but AresPlot has 0 monitored slots -> disabled
    expect(
      evaluateCaptureReadiness({
        isRecording: false,
        dataSource: 'rtt',
        isConnected: true,
        protocol: 'aresplot',
        monitoredSlotsCount: 0,
        customParserCode: '',
        simConfig: baseSim,
        maxBufferPoints: 120000,
        locale: 'zh-CN',
      }).canToggle
    ).toBe(false);

    // RTT connected + AresPlot has >= 1 monitored slot -> enabled!
    expect(
      evaluateCaptureReadiness({
        isRecording: false,
        dataSource: 'rtt',
        isConnected: true,
        protocol: 'aresplot',
        monitoredSlotsCount: 2,
        customParserCode: '',
        simConfig: baseSim,
        maxBufferPoints: 120000,
        locale: 'zh-CN',
      }).canToggle
    ).toBe(true);

    // SIM with invalid 0 Hz -> disabled
    expect(
      evaluateCaptureReadiness({
        isRecording: false,
        dataSource: 'simulated',
        isConnected: false,
        protocol: 'default',
        monitoredSlotsCount: 0,
        customParserCode: '',
        simConfig: { ...baseSim, frequencyHz: 0 },
        maxBufferPoints: 120000,
        locale: 'zh-CN',
      }).canToggle
    ).toBe(false);
  });
});
