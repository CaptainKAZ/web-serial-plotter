import { availableSources, hardwareOnly } from '../../sources';
import React, { useRef, useState } from 'react';
import {
  Cable,
  ChevronDown,
  Cpu,
  Download,
  FileCode2,
  GripVertical,
  History,
  Play,
  Plus,
  Radio,
  Search,
  SendHorizontal,
  Sliders,
  Square,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { toast } from 'sonner';
import {
  filterElfSymbols,
  formatElfTimestamp,
  type AresOriginalTypeValue,
  type DataSourceType,
  type ProtocolType,
} from '@plotter/core';
import { aresLogoDark, aresLogoLight } from '../../assets/logos';
import { listAuthorizedStlinkDevices, type AuthorizedDeviceSummary } from '@plotter/core';
import { appController } from '../../controller';
import { VirtualAxesSection } from './VirtualAxesSection';
import { evaluateCaptureReadiness, type PanelId, useAppStore, useT } from '../../store/useAppStore';
import { CustomSelect } from '../common/CustomSelect';
import { SubWindowShell } from './SubWindowShell';

const BAUD_PRESETS = [
  9600, 19200, 38400, 57600, 115200, 230400, 250000, 460800, 921600, 1000000, 2000000, 2500000,
];

const SWD_CLOCK_OPTIONS = [
  { value: 1000000, label: '1.0 MHz' },
  { value: 2000000, label: '2.0 MHz' },
  { value: 4000000, label: '4.0 MHz' },
  { value: 10000000, label: '10.0 MHz' },
] as const;

function formatDurationSec(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return '--';
  const total = Math.round(sec);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

const UnitInput: React.FC<
  React.InputHTMLAttributes<HTMLInputElement> & { unit?: string }
> = ({ unit, className = '', ...props }) => (
  <div className="relative">
    <input
      {...props}
      className={`inst-input font-mono tabular-nums ${unit ? 'pr-9' : ''} ${className}`}
    />
    {unit && (
      <span className="text-[10px] font-mono text-[var(--text-muted)] pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2">
        {unit}
      </span>
    )}
  </div>
);

/**
 * Editable Baud Rate Combo Box: supports typing ANY custom baud rate (like 250000 / 1500000)
 * as well as one-click selection from common presets, matching v1 functionality without ugly native <datalist>.
 */
const BaudRateCombo: React.FC<{
  value: number;
  disabled?: boolean;
  onChange: (baud: number) => void;
}> = ({ value, disabled, onChange }) => {
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState(String(value));

  React.useEffect(() => {
    setDraft(String(value));
  }, [value]);

  const commit = (raw: string) => {
    const num = parseInt(raw, 10);
    if (Number.isFinite(num) && num >= 300 && num <= 12_000_000) {
      onChange(num);
      setDraft(String(num));
    } else {
      setDraft(String(value));
    }
  };

  return (
    <div className="relative">
      <input
        type="number"
        disabled={disabled}
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={() => commit(draft)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') commit(draft);
        }}
        className="inst-input font-mono tabular-nums pr-7"
      />
      <button
        type="button"
        disabled={disabled}
        onClick={() => setOpen((v) => !v)}
        className="absolute right-1 top-1/2 -translate-y-1/2 p-1 text-[var(--text-muted)] hover:text-[var(--text-primary)] disabled:opacity-40 cursor-pointer"
      >
        <ChevronDown className="w-3.5 h-3.5" />
      </button>
      {open && !disabled && (
        <div
          onMouseLeave={() => setOpen(false)}
          className="absolute left-0 right-0 top-full mt-1 z-50 p-1 rounded-xl bg-[var(--bg-card)] border border-[var(--border-control)] shadow-2xl max-h-48 overflow-y-auto"
        >
          {BAUD_PRESETS.map((b) => (
            <button
              key={b}
              type="button"
              onClick={() => {
                onChange(b);
                setDraft(String(b));
                setOpen(false);
              }}
              className={`w-full px-2.5 py-1 rounded-lg text-xs font-mono text-left cursor-pointer ${
                b === value
                  ? 'bg-teal-400/12 text-[var(--accent-teal)] font-semibold'
                  : 'text-[var(--text-primary)] hover:bg-[var(--bg-hover)]'
              }`}
            >
              {b}
            </button>
          ))}
        </div>
      )}
    </div>
  );
};

export const ControlSidebar: React.FC = () => {
  const t = useT();
  const locale = useAppStore((s) => s.locale);
  const theme = useAppStore((s) => s.theme);
  const hostMode = useAppStore((s) => s.hostMode);
  const toggleLocale = useAppStore((s) => s.toggleLocale);
  const dataSource = useAppStore((s) => s.dataSource);
  const protocol = useAppStore((s) => s.protocol);
  const customParserCode = useAppStore((s) => s.customParserCode);
  const isConnected = useAppStore((s) => s.isConnected);
  const isRecording = useAppStore((s) => s.isRecording);
  const sampleRateHz = useAppStore((s) => s.sampleRateHz);
  const bufferedPoints = useAppStore((s) => s.bufferedPoints);
  const maxBufferPoints = useAppStore((s) => s.maxBufferPoints);
  const simConfig = useAppStore((s) => s.simConfig);
  const serialConfig = useAppStore((s) => s.serialConfig);
  const rttConfig = useAppStore((s) => s.rttConfig);
  const rttControlBlock = useAppStore((s) => s.rttControlBlock);
  const elfSymbols = useAppStore((s) => s.elfSymbols);
  const elfMetadata = useAppStore((s) => s.elfMetadata);
  const activeElfId = useAppStore((s) => s.activeElfId);
  const storedElfList = useAppStore((s) => s.storedElfList);
  const monitoredSlots = useAppStore((s) => s.monitoredSlots);
  const maxMonitorSlots = useAppStore((s) => s.maxMonitorSlots);
  const latestValues = useAppStore((s) => s.latestValues);
  const aresSampleRateHz = useAppStore((s) => s.aresSampleRateHz);

  const setDataSource = useAppStore((s) => s.setDataSource);
  const setCustomParserCode = useAppStore((s) => s.setCustomParserCode);
  const updateSerialConfig = useAppStore((s) => s.updateSerialConfig);
  const updateRttConfig = useAppStore((s) => s.updateRttConfig);
  const setAresSampleRateHz = useAppStore((s) => s.setAresSampleRateHz);
  const setCommandPaletteOpen = useAppStore((s) => s.setCommandPaletteOpen);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [quickSearch, setQuickSearch] = useState('');
  const [varInputValues, setVarInputValues] = useState<Record<string, string>>({});
  const [busyConnect, setBusyConnect] = useState(false);
  const [authorizedStlinks, setAuthorizedStlinks] = useState<AuthorizedDeviceSummary[]>([]);
  const [selectedStlinkId, setSelectedStlinkId] = useState<string>('auto');

  const refreshAuthorizedStlinks = React.useCallback(async () => {
    try {
      const { summaries } = await listAuthorizedStlinkDevices();
      setAuthorizedStlinks(summaries);
      setSelectedStlinkId((prev) => {
        if (prev === '__choose_new__') return prev;
        if (prev !== 'auto' && summaries.some((d) => d.id === prev)) return prev;
        return summaries.length === 1 ? summaries[0].id : 'auto';
      });
    } catch {
      // Ignore if WebUSB unavailable
    }
  }, []);

  React.useEffect(() => {
    if (dataSource !== 'rtt' || rttConfig.probeType !== 'stlink') return;
    void refreshAuthorizedStlinks();
    const usb = (navigator as Navigator & { usb?: EventTarget }).usb;
    if (!usb || typeof usb.addEventListener !== 'function') return;
    const onUsbChange = () => void refreshAuthorizedStlinks();
    usb.addEventListener('connect', onUsbChange);
    usb.addEventListener('disconnect', onUsbChange);
    return () => {
      usb.removeEventListener('connect', onUsbChange);
      usb.removeEventListener('disconnect', onUsbChange);
    };
  }, [dataSource, rttConfig.probeType, isConnected, refreshAuthorizedStlinks]);
  const [dragSlotIdx, setDragSlotIdx] = useState<number | null>(null);

  const hardwareLocked = dataSource !== 'simulated' && isConnected;
  const hasBufferedData = bufferedPoints > 0 || appController.ringBuffer.length > 0;
  const bufferPct = Math.min(100, (bufferedPoints / Math.max(1, maxBufferPoints)) * 100);
  const captureReadiness = evaluateCaptureReadiness({
    isRecording,
    dataSource,
    isConnected,
    protocol,
    monitoredSlotsCount: monitoredSlots.length,
    customParserCode,
    simConfig,
    maxBufferPoints,
    locale,
    hostMode,
  });

  // Buffer time estimation (100% parity with original v1 calculateBufferEstimate!)
  let bufferEstimateLabel = '';
  if (isRecording && sampleRateHz > 0) {
    const totalSec = maxBufferPoints / sampleRateHz;
    const remPoints = Math.max(0, maxBufferPoints - bufferedPoints);
    const remSec = remPoints / sampleRateHz;
    bufferEstimateLabel =
      remPoints === 0
        ? ` (${t.sidebar.bufferFull} ~${formatDurationSec(totalSec)})`
        : ` (${t.sidebar.bufferRemaining} ~${formatDurationSec(remSec)})`;
  }

  // AresPlot section ONLY displays when a hardware stream is selected AND protocol is 'aresplot'!
  const showProtocolSection = dataSource !== 'simulated';
  const showAresplotSection = dataSource !== 'simulated' && protocol === 'aresplot';

  const quickResults =
    showAresplotSection && quickSearch.trim().length > 0
      ? filterElfSymbols(elfSymbols, { query: quickSearch, limit: 10, onlyMonitorable: true })
      : [];

  const handleSwitchSource = async (nextSource: DataSourceType) => {
    if (nextSource === dataSource) return;
    if (hardwareLocked) return;
    if (isRecording) {
      await appController.stopRecording();
    }
    if (dataSource === 'simulated' && isConnected) {
      useAppStore.getState().setRuntimePatch({ isConnected: false });
    }
    setDataSource(nextSource);
  };

  const handleToggleCapture = async () => {
    try {
      if (isRecording) {
        await appController.stopRecording();
      } else {
        await appController.startRecording();
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  };

  const handleConnectToggle = async () => {
    setBusyConnect(true);
    try {
      if (isConnected) {
        await appController.disconnect();
      } else if (dataSource === 'rtt' && rttConfig.probeType === 'stlink') {
        if (selectedStlinkId === '__choose_new__') {
          await appController.connect({ forceChooser: true });
        } else if (selectedStlinkId !== 'auto') {
          await appController.connect({ deviceId: selectedStlinkId });
        } else {
          await appController.connect();
        }
        await refreshAuthorizedStlinks();
      } else {
        await appController.connect();
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyConnect(false);
    }
  };

  const handleElfUpload = async (file: File) => {
    try {
      const ab = await file.arrayBuffer();
      await appController.loadElfBytes(file.name, new Uint8Array(ab), { persist: true });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  };

  const handleWriteVariable = async (
    key: string,
    address: number,
    protocolType: AresOriginalTypeValue | null
  ) => {
    if (protocolType === null) return;
    const raw = varInputValues[key];
    const num = Number(raw);
    if (!raw || !Number.isFinite(num)) {
      toast.error('Please enter a valid finite number.');
      return;
    }
    try {
      await appController.writeMcuVariable(address, protocolType, num);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  };

  const rttChannelOptions = (
    rttControlBlock?.upChannels ?? [
      { index: 0, name: 'CH0' },
      { index: 1, name: 'CH1' },
    ]
  ).map((ch) => ({
    value: ch.index,
    label: `#${ch.index} ${ch.name}`,
  }));

  return (
    <SubWindowShell panelId="sidebar" title={t.windows.sidebar} accentColor="teal">
      <div className="flex-1 min-w-0 overflow-y-auto overflow-x-hidden p-2.5 space-y-3 select-none">
        {hostMode === 'vscode' && (
          <section className="space-y-2 pb-2.5 border-b border-[var(--border-card)]">
            <div className="flex items-center justify-between gap-1.5 min-w-0">
              <div className="flex items-center gap-1.5 min-w-0">
                <img
                  src={theme === 'dark' ? aresLogoDark : aresLogoLight}
                  alt="ARES"
                  className="h-4 w-auto object-contain shrink-0"
                />
                <span
                  className={`w-1.5 h-1.5 rounded-full shrink-0 ${
                    isRecording
                      ? 'bg-teal-400 animate-pulse'
                      : isConnected
                        ? 'bg-emerald-400'
                        : 'bg-slate-500/60'
                  }`}
                />
                <span className="text-[10px] font-mono tabular-nums text-[var(--text-secondary)] truncate">
                  {sampleRateHz.toLocaleString()} Hz
                </span>
              </div>
              <div className="flex items-center gap-1 shrink-0">
                <button
                  type="button"
                  onClick={toggleLocale}
                  title="切换语言 / Switch Language"
                  className="h-6 px-1.5 rounded-md text-[10px] font-semibold bg-[var(--bg-inset)] border border-[var(--border-control)] hover:bg-[var(--bg-hover)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] whitespace-nowrap shrink-0 cursor-pointer"
                >
                  {locale === 'zh-CN' ? 'EN' : '中'}
                </button>
              </div>
            </div>

            <div className="space-y-1">
              <div className="text-[10px] font-semibold tracking-wide text-[var(--text-muted)] px-0.5 whitespace-nowrap truncate">
                {locale === 'zh-CN' ? '仪器标签页' : 'Instrument Tabs'}
              </div>
              <div className="grid grid-cols-2 gap-1">
                {(
                  [
                    ['plot', locale === 'zh-CN' ? '波形示波器' : 'Waveform'],
                    ['terminal', locale === 'zh-CN' ? '流式终端' : 'Terminal'],
                    ['quat', locale === 'zh-CN' ? '3D 姿态' : '3D Attitude'],
                    ['xy', locale === 'zh-CN' ? 'XY 轨迹' : 'XY Plot'],
                    ['xyz', locale === 'zh-CN' ? '3D 轨迹' : '3D Path'],
                    ['fft', locale === 'zh-CN' ? 'FFT 频谱' : 'FFT Spectrum'],
                  ] as Array<[PanelId, string]>
                ).map(([id, label]) => (
                  <button
                    key={id}
                    type="button"
                    onClick={() => appController.openHostPanel(id)}
                    className="min-w-0 h-7 px-2 rounded-lg text-[11px] font-medium whitespace-nowrap truncate text-center bg-[var(--bg-inset)] border border-[var(--border-control)] hover:border-teal-400/50 hover:text-[var(--accent-teal)] text-[var(--text-secondary)] transition-colors cursor-pointer"
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>
          </section>
        )}
        {/* 1. Always-Visible Capture, Buffer & CSV Export Section (100% parity with original v1!) */}
        <section className="space-y-2.5">
          <div className="flex items-center justify-between px-0.5">
            <span className="text-[11px] font-semibold tracking-wide text-[var(--text-secondary)]">
              {t.sidebar.captureAndExport}
            </span>
          </div>

          {/* Data Source Switcher */}
          <div className={`grid ${hardwareOnly ? 'grid-cols-2' : 'grid-cols-3'} gap-1 p-1 rounded-xl bg-[var(--bg-inset)] border border-[var(--border-card)]`}>
            {(
              [
                ['simulated', Radio, 'SIM'],
                ['webserial', Cable, 'UART'],
                ['rtt', Cpu, 'RTT'],
              ] as Array<[DataSourceType, React.ElementType, string]>
            ).filter(([ds]) => availableSources.includes(ds)).map(([ds, Icon, label]) => {
              const active = dataSource === ds;
              return (
                <button
                  key={ds}
                  disabled={hardwareLocked && !active}
                  onClick={() => handleSwitchSource(ds)}
                  className={`min-w-0 h-7 px-1 rounded-lg text-[11px] font-semibold inline-flex items-center justify-center gap-1 whitespace-nowrap truncate transition-all cursor-pointer disabled:opacity-35 ${
                    active
                      ? 'bg-[var(--bg-card)] text-[var(--text-primary)] shadow-xs border border-[var(--border-control)]'
                      : 'text-[var(--text-muted)] hover:text-[var(--text-primary)]'
                  }`}
                >
                  <Icon
                    className={`w-3.5 h-3.5 shrink-0 ${active ? 'text-[var(--accent-teal)]' : ''}`}
                  />
                  <span className="truncate">{label}</span>
                </button>
              );
            })}
          </div>

          {/* Buffer Capacity, Usage Progress Bar, Start/Stop & Prominent CSV Download / Clear Buttons */}
          <div className="p-2.5 rounded-xl bg-[var(--bg-inset)] border border-[var(--border-card)] space-y-2.5">
            <div className="space-y-1">
              <span className="text-[11px] text-[var(--text-secondary)] block">
                {t.sidebar.maxBufferPoints}
              </span>
              <UnitInput
                type="number"
                step={10000}
                min={1000}
                max={6000000}
                unit="pts"
                value={maxBufferPoints}
                onChange={(e) => appController.setMaxBufferPoints(Number(e.target.value))}
              />
            </div>

            <div className="space-y-1">
              <div className="flex items-center justify-between text-[10px] font-mono text-[var(--text-secondary)] tabular-nums">
                <span className="truncate">
                  {bufferedPoints.toLocaleString()} / {maxBufferPoints.toLocaleString()}{' '}
                  {t.sidebar.bufferPointsUnit}
                  {bufferEstimateLabel}
                </span>
                <span>{bufferPct.toFixed(0)}%</span>
              </div>
              <div className="w-full h-1.5 rounded-full bg-[var(--bg-input)] border border-[var(--border-card)] overflow-hidden">
                <div
                  className="h-full rounded-full bg-gradient-to-r from-teal-400 to-orange-400 transition-all duration-150"
                  style={{ width: `${bufferPct}%` }}
                />
              </div>
            </div>

            {/* Live Readiness Status Indicator (matches original v1 statusMessage) */}
            <div className="flex items-center gap-1.5 px-1 text-[11px] text-[var(--text-muted)]">
              <span
                className={`w-1.5 h-1.5 rounded-full shrink-0 ${
                  isRecording
                    ? 'bg-orange-400 animate-pulse'
                    : captureReadiness.canToggle
                      ? 'bg-emerald-400'
                      : 'bg-slate-400/50'
                }`}
              />
              <span className="truncate">{captureReadiness.reason}</span>
            </div>

            {/* Primary Start / Stop Capture Button (Disabled until connection & required parameters are valid!) */}
            <button
              disabled={!captureReadiness.canToggle}
              title={captureReadiness.reason}
              onClick={handleToggleCapture}
              className={`w-full h-8 rounded-lg text-xs font-semibold inline-flex items-center justify-center gap-1.5 transition-all cursor-pointer disabled:opacity-35 disabled:cursor-not-allowed ${
                isRecording
                  ? 'bg-orange-500 hover:bg-orange-600 text-white'
                  : 'bg-teal-400 hover:bg-teal-300 text-slate-950'
              }`}
            >
              {isRecording ? (
                <>
                  <Square className="w-3 h-3 fill-current" />
                  <span>{t.sidebar.stopRecord}</span>
                </>
              ) : (
                <>
                  <Play className="w-3 h-3 fill-current" />
                  <span>{t.sidebar.startRecord}</span>
                </>
              )}
            </button>

            {/* Prominent Download CSV + Clear Data Buttons */}
            <div className="grid grid-cols-2 gap-1.5 [&>*]:min-w-0">
              <button
                type="button"
                disabled={!hasBufferedData}
                onClick={() => appController.exportCsv()}
                className="min-w-0 h-7 px-2 rounded-lg text-[11px] font-semibold inline-flex items-center justify-center gap-1 whitespace-nowrap truncate bg-[var(--bg-card)] border border-[var(--border-control)] hover:border-teal-400/50 text-[var(--text-primary)] disabled:opacity-35 disabled:cursor-not-allowed transition-colors cursor-pointer"
              >
                <Download className="w-3.5 h-3.5 text-[var(--accent-teal)] shrink-0" />
                <span className="truncate">{t.sidebar.exportCsv}</span>
              </button>

              <button
                type="button"
                disabled={!hasBufferedData && !isRecording}
                onClick={() => appController.clearBuffer()}
                className="h-7 px-2 rounded-lg text-[11px] font-semibold inline-flex items-center justify-center gap-1.5 bg-[var(--bg-card)] border border-[var(--border-control)] hover:border-rose-500/40 hover:text-rose-400 text-[var(--text-secondary)] disabled:opacity-35 disabled:cursor-not-allowed transition-colors cursor-pointer"
              >
                <Trash2 className="w-3.5 h-3.5 shrink-0" />
                <span className="truncate">{t.sidebar.clearData}</span>
              </button>
            </div>
          </div>
        </section>

        {/* 2. Transport-Specific Settings Section */}
        {!hardwareOnly && dataSource === 'simulated' && (
          <section className="space-y-2">
            <span className="text-[11px] font-semibold tracking-wide text-[var(--text-secondary)] px-0.5 block">
              {t.sidebar.simSettings}
            </span>
            <div className="p-2.5 rounded-xl bg-[var(--bg-inset)] border border-[var(--border-card)] space-y-2">
              <div className="grid grid-cols-2 gap-1.5 [&>*]:min-w-0">
                <div className="space-y-1 min-w-0">
                  <span className="text-[11px] text-[var(--text-secondary)] block truncate">
                    {t.sidebar.simChannels}
                  </span>
                  <UnitInput
                    type="number"
                    min={1}
                    max={48}
                    unit="CH"
                    value={simConfig.numChannels}
                    onChange={(e) =>
                      appController.updateSimConfig({
                        numChannels: Math.max(1, Number(e.target.value)),
                      })
                    }
                  />
                </div>
                <div className="space-y-1 min-w-0">
                  <span className="text-[11px] text-[var(--text-secondary)] block truncate">
                    {t.sidebar.simFrequency}
                  </span>
                  <UnitInput
                    type="number"
                    min={1}
                    max={10000}
                    unit="Hz"
                    value={simConfig.frequencyHz}
                    onChange={(e) =>
                      appController.updateSimConfig({
                        frequencyHz: Math.max(1, Number(e.target.value)),
                      })
                    }
                  />
                </div>
              </div>
              <div className="space-y-1 min-w-0">
                <span className="text-[11px] text-[var(--text-secondary)] block truncate">
                  {t.sidebar.simAmplitude}
                </span>
                <UnitInput
                  type="number"
                  step={0.1}
                  min={0.1}
                  unit="V"
                  value={simConfig.amplitude}
                  onChange={(e) =>
                    appController.updateSimConfig({
                      amplitude: Math.max(0.01, Number(e.target.value)),
                    })
                  }
                />
              </div>
            </div>
          </section>
        )}

        {dataSource === 'webserial' && (
          <section className="space-y-2">
            <span className="text-[11px] font-semibold tracking-wide text-[var(--text-secondary)] px-0.5 block">
              {t.sidebar.serialSettings}
            </span>
            <div className="p-2.5 rounded-xl bg-[var(--bg-inset)] border border-[var(--border-card)] space-y-2.5">
              <button
                disabled={busyConnect}
                onClick={handleConnectToggle}
                className={`w-full h-8 rounded-lg text-xs font-semibold transition-all cursor-pointer ${
                  isConnected
                    ? 'bg-rose-500/12 text-rose-400 border border-rose-500/30 hover:bg-rose-500/20'
                    : 'bg-[var(--text-primary)] text-[var(--bg-card)] hover:opacity-90'
                }`}
              >
                {isConnected ? t.sidebar.disconnect : t.sidebar.connect}
              </button>

              {/* Custom + Preset Baud Rate */}
              <div className="space-y-1 min-w-0">
                <span className="text-[11px] text-[var(--text-secondary)] block truncate">
                  {t.sidebar.baudRate}
                </span>
                <BaudRateCombo
                  disabled={isConnected || isRecording}
                  value={serialConfig.baudRate}
                  onChange={(baudRate) => updateSerialConfig({ baudRate })}
                />
              </div>

              {/* Full Serial Framing Parameters: Data Bits, Stop Bits, Parity, Flow Control */}
              <div className="grid grid-cols-2 gap-1.5 [&>*]:min-w-0">
                <div className="space-y-1 min-w-0">
                  <span className="text-[11px] text-[var(--text-secondary)] block truncate">
                    {t.sidebar.dataBits}
                  </span>
                  <CustomSelect
                    mono
                    disabled={isConnected || isRecording}
                    value={serialConfig.dataBits}
                    options={[
                      { value: 8, label: '8' },
                      { value: 7, label: '7' },
                    ]}
                    onChange={(v) => updateSerialConfig({ dataBits: v as 7 | 8 })}
                  />
                </div>
                <div className="space-y-1 min-w-0">
                  <span className="text-[11px] text-[var(--text-secondary)] block truncate">
                    {t.sidebar.stopBits}
                  </span>
                  <CustomSelect
                    mono
                    disabled={isConnected || isRecording}
                    value={serialConfig.stopBits}
                    options={[
                      { value: 1, label: '1' },
                      { value: 2, label: '2' },
                    ]}
                    onChange={(v) => updateSerialConfig({ stopBits: v as 1 | 2 })}
                  />
                </div>
                <div className="space-y-1 min-w-0">
                  <span className="text-[11px] text-[var(--text-secondary)] block truncate">
                    {t.sidebar.parity}
                  </span>
                  <CustomSelect
                    disabled={isConnected || isRecording}
                    value={serialConfig.parity}
                    options={[
                      { value: 'none', label: t.sidebar.parityNone },
                      { value: 'even', label: t.sidebar.parityEven },
                      { value: 'odd', label: t.sidebar.parityOdd },
                    ]}
                    onChange={(v) => updateSerialConfig({ parity: v })}
                  />
                </div>
                <div className="space-y-1 min-w-0">
                  <span className="text-[11px] text-[var(--text-secondary)] block truncate">
                    {t.sidebar.flowControl}
                  </span>
                  <CustomSelect
                    disabled={isConnected || isRecording}
                    value={serialConfig.flowControl}
                    options={[
                      { value: 'none', label: t.sidebar.flowNone },
                      { value: 'hardware', label: t.sidebar.flowHardware },
                    ]}
                    onChange={(v) => updateSerialConfig({ flowControl: v })}
                  />
                </div>
              </div>
            </div>
          </section>
        )}

        {dataSource === 'rtt' && (
          <section className="space-y-2">
            <span className="text-[11px] font-semibold tracking-wide text-[var(--text-secondary)] px-0.5 block">
              {t.sidebar.rttSettings}
            </span>
            <div className="p-2.5 rounded-xl bg-[var(--bg-inset)] border border-[var(--border-card)] space-y-2">
              <button
                disabled={busyConnect}
                onClick={handleConnectToggle}
                className={`w-full h-8 rounded-lg text-xs font-semibold transition-all cursor-pointer ${
                  isConnected
                    ? 'bg-rose-500/12 text-rose-400 border border-rose-500/30 hover:bg-rose-500/20'
                    : 'bg-[var(--text-primary)] text-[var(--bg-card)] hover:opacity-90'
                }`}
              >
                {isConnected ? t.sidebar.disconnect : t.sidebar.connect}
              </button>

              <div className="space-y-1 min-w-0">
                <span className="text-[11px] text-[var(--text-secondary)] block truncate">
                  {t.sidebar.probeType}
                </span>
                <CustomSelect
                  disabled={isConnected}
                  value={rttConfig.probeType}
                  options={[
                    { value: 'stlink', label: t.sidebar.probeStlink },
                    { value: 'cmsis-dap', label: t.sidebar.probeDap },
                  ]}
                  onChange={(v) => updateRttConfig({ probeType: v })}
                />
              </div>

              {rttConfig.probeType === 'stlink' && (
                <div className="space-y-1 min-w-0">
                  <span className="text-[11px] text-[var(--text-secondary)] block truncate">
                    {locale === 'zh-CN' ? '目标探针 (多设备选择)' : 'Target Probe'}
                  </span>
                  <CustomSelect
                    mono
                    disabled={isConnected}
                    value={selectedStlinkId}
                    options={[
                      ...(authorizedStlinks.length === 0
                        ? [
                            {
                              value: 'auto',
                              label:
                                locale === 'zh-CN'
                                  ? '首次连接弹窗选择 ST-Link'
                                  : 'Choose ST-Link on Connect',
                            },
                          ]
                        : authorizedStlinks.length > 1
                          ? [
                              {
                                value: 'auto',
                                label:
                                  locale === 'zh-CN'
                                    ? `每次连接弹窗选择 (${authorizedStlinks.length} 台)`
                                    : `Ask on Connect (${authorizedStlinks.length} probes)`,
                              },
                            ]
                          : []),
                      ...authorizedStlinks.map((d) => ({ value: d.id, label: d.label })),
                      {
                        value: '__choose_new__',
                        label:
                          locale === 'zh-CN'
                            ? '+ 选择 / 授权其他 ST-Link...'
                            : '+ Choose / Authorize Another ST-Link...',
                      },
                    ]}
                    onChange={(v) => setSelectedStlinkId(v)}
                  />
                </div>
              )}

              <div className="grid grid-cols-2 gap-1.5 [&>*]:min-w-0">
                <div className="space-y-1 min-w-0">
                  <span className="text-[11px] text-[var(--text-secondary)] block truncate">
                    {t.sidebar.swdClock}
                  </span>
                  <CustomSelect
                    mono
                    disabled={isConnected}
                    value={rttConfig.swdClockHz}
                    options={SWD_CLOCK_OPTIONS}
                    onChange={(v) => updateRttConfig({ swdClockHz: v })}
                  />
                </div>
                <div className="space-y-1 min-w-0">
                  <span className="text-[11px] text-[var(--text-secondary)] block truncate">
                    {t.sidebar.upChannel}
                  </span>
                  <CustomSelect
                    mono
                    value={rttConfig.upChannel}
                    options={rttChannelOptions}
                    onChange={(v) => updateRttConfig({ upChannel: v })}
                  />
                </div>
              </div>

              <div className="space-y-1 min-w-0">
                <span className="text-[11px] text-[var(--text-secondary)] block truncate">
                  {t.sidebar.rttScanMode}
                </span>
                <CustomSelect
                  disabled={isConnected}
                  value={rttConfig.scanMode}
                  options={[
                    { value: 'auto-elf', label: t.sidebar.scanAutoElf },
                    { value: 'manual', label: t.sidebar.scanManual },
                  ]}
                  onChange={(v) => updateRttConfig({ scanMode: v })}
                />
              </div>

              {rttConfig.scanMode === 'manual' && (
                <div className="grid grid-cols-2 gap-1.5 [&>*]:min-w-0">
                  <div className="space-y-1 min-w-0">
                    <span className="text-[11px] text-[var(--text-secondary)] block truncate">
                      {t.sidebar.ramStart}
                    </span>
                    <input
                      type="text"
                      disabled={isConnected}
                      defaultValue={`0x${rttConfig.ramStartAddress.toString(16).toUpperCase()}`}
                      onBlur={(e) => {
                        const parsed = parseInt(e.target.value, 16);
                        if (Number.isFinite(parsed)) {
                          updateRttConfig({ ramStartAddress: parsed >>> 0 });
                        }
                      }}
                      className="inst-input font-mono"
                    />
                  </div>
                  <div className="space-y-1 min-w-0">
                    <span className="text-[11px] text-[var(--text-secondary)] block truncate">
                      {t.sidebar.ramSizeKb}
                    </span>
                    <UnitInput
                      type="number"
                      disabled={isConnected}
                      unit="KB"
                      value={Math.round(rttConfig.ramScanSize / 1024)}
                      onChange={(e) =>
                        updateRttConfig({
                          ramScanSize: Math.max(4, Number(e.target.value)) * 1024,
                        })
                      }
                    />
                  </div>
                </div>
              )}

              {rttControlBlock && (
                <div className="px-2.5 py-1.5 rounded-lg bg-emerald-500/10 border border-emerald-500/25 text-[11px] font-mono text-emerald-400 truncate">
                  {t.sidebar.rttLocatedAt} 0x{rttControlBlock.address.toString(16).toUpperCase()}
                </div>
              )}
            </div>
          </section>
        )}

        {/* 3. Protocol & Parser Section (Hidden in SIM mode!) */}
        {showProtocolSection && (
          <section className="space-y-2">
            <div className="flex items-center gap-1.5 px-0.5">
              <Sliders className="w-3.5 h-3.5 text-[var(--accent-teal)]" />
              <span className="text-[11px] font-semibold tracking-wide text-[var(--text-secondary)]">
                {t.sidebar.protocolSection}
              </span>
            </div>

            <CustomSelect
              disabled={isRecording}
              value={protocol}
              options={[
                { value: 'default', label: t.sidebar.protoDefault },
                { value: 'justfloat', label: t.sidebar.protoJustFloat },
                { value: 'firewater', label: t.sidebar.protoFireWater },
                { value: 'aresplot', label: t.sidebar.protoAresplot },
                { value: 'custom', label: t.sidebar.protoCustom },
              ]}
              onChange={(v) => appController.setProtocol(v as ProtocolType)}
            />

            {protocol === 'custom' && (
              <div className="space-y-2 pt-1">
                <textarea
                  rows={5}
                  disabled={isRecording}
                  value={customParserCode}
                  onChange={(e) => setCustomParserCode(e.target.value)}
                  placeholder={t.sidebar.customCodePlaceholder}
                  className="w-full p-2.5 rounded-xl text-[11px] font-mono bg-[var(--bg-input)] border border-[var(--border-control)] focus:outline-none focus:border-teal-400/50 disabled:opacity-45"
                />
                <button
                  disabled={isRecording}
                  onClick={() => appController.setProtocol('custom', customParserCode)}
                  className="w-full h-7 rounded-lg bg-orange-500 hover:bg-orange-400 text-white text-xs font-semibold disabled:opacity-40 cursor-pointer"
                >
                  {t.sidebar.applyParser}
                </button>
              </div>
            )}
          </section>
        )}

        {/* 4. AresPlot ELF Firmware & Live Tuning (Strictly shown ONLY when protocol === 'aresplot'!) */}
        <VirtualAxesSection />

        {showAresplotSection && (
          <section className="space-y-2.5">
            <div className="flex items-center justify-between px-0.5">
              <div className="flex items-center gap-1.5 min-w-0">
                <FileCode2 className="w-3.5 h-3.5 text-[var(--accent-orange)] shrink-0" />
                <span className="text-[11px] font-semibold tracking-wide text-[var(--text-secondary)] truncate">
                  {t.ares.sectionTitle}
                </span>
              </div>
              <span className="text-[10px] font-mono text-[var(--text-muted)] tabular-nums shrink-0">
                {monitoredSlots.length}/{maxMonitorSlots}
              </span>
            </div>

            <div
              onClick={() => fileInputRef.current?.click()}
              onDragOver={(e) => e.preventDefault()}
              onDrop={(e) => {
                e.preventDefault();
                const f = e.dataTransfer.files?.[0];
                if (f) handleElfUpload(f);
              }}
              className="group p-3 rounded-xl border border-dashed border-[var(--border-control)] hover:border-teal-400/50 bg-[var(--bg-inset)]/70 hover:bg-[var(--bg-inset)] text-center cursor-pointer transition-all"
            >
              <input
                ref={fileInputRef}
                type="file"
                accept=".elf,.axf,.out"
                className="hidden"
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  if (f) handleElfUpload(f);
                  e.target.value = '';
                }}
              />
              <div className="inline-flex items-center justify-center w-7 h-7 rounded-lg bg-teal-500/10 text-[var(--accent-teal)] mb-1 group-hover:scale-105 transition-transform">
                <Upload className="w-3.5 h-3.5" />
              </div>
              <div className="text-xs font-medium text-[var(--text-primary)]">
                {t.ares.dropElfTitle}
              </div>
              <p className="text-[10px] text-[var(--text-muted)] mt-0.5">{t.ares.dropElfHint}</p>
            </div>

            {storedElfList.length > 0 && (
              <div className="space-y-1.5">
                <div className="flex items-center gap-1 text-[10px] font-medium text-[var(--text-muted)] px-0.5">
                  <History className="w-3 h-3" />
                  <span>{t.ares.elfHistory}</span>
                </div>
                <div className="max-h-28 overflow-y-auto space-y-1 pr-0.5">
                  {storedElfList.map((item) => {
                    const active = item.id === activeElfId;
                    return (
                      <div
                        key={item.id}
                        onClick={() => appController.activateStoredElf(item.id)}
                        className={`flex items-center justify-between px-2.5 py-1.5 rounded-lg border text-[11px] cursor-pointer transition-all ${
                          active
                            ? 'border-teal-400/45 bg-teal-400/10'
                            : 'border-[var(--border-card)] bg-[var(--bg-inset)] hover:border-[var(--border-control)]'
                        }`}
                      >
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-1.5">
                            <span className="font-medium truncate text-[var(--text-primary)]">
                              {item.fileName}
                            </span>
                            <span className="text-[9px] font-mono px-1.5 py-0.2 rounded bg-[var(--bg-card)] text-[var(--text-secondary)]">
                              {item.symbolCount}
                            </span>
                            {item.rttSymbolAddress !== null && (
                              <span className="text-[9px] font-mono px-1 rounded bg-emerald-500/15 text-emerald-400">
                                RTT
                              </span>
                            )}
                          </div>
                          <div className="text-[10px] font-mono text-[var(--text-muted)] tabular-nums truncate">
                            {formatElfTimestamp(item.uploadedAt, locale)} ·{' '}
                            {(item.sizeBytes / 1024).toFixed(0)}KB
                          </div>
                        </div>
                        <button
                          type="button"
                          title={t.ares.deleteElfTitle}
                          onClick={(e) => {
                            e.stopPropagation();
                            appController.deleteStoredElf(item.id);
                          }}
                          className="p-1 rounded hover:bg-rose-500/15 text-[var(--text-muted)] hover:text-rose-400 cursor-pointer shrink-0"
                        >
                          <Trash2 className="w-3 h-3" />
                        </button>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            {elfSymbols.length > 0 && (
              <div className="flex items-center justify-between px-2.5 py-1.5 rounded-lg bg-[var(--bg-inset)] border border-[var(--border-card)] text-[11px] font-mono">
                <span className="text-[var(--accent-teal)] truncate">
                  {elfSymbols.length.toLocaleString()} {t.ares.symbolsLoaded}
                </span>
                {elfMetadata?.rtt_symbol_address && (
                  <span className="text-emerald-400 shrink-0">
                    RTT 0x{elfMetadata.rtt_symbol_address.toString(16).toUpperCase()}
                  </span>
                )}
              </div>
            )}

            {/* Quick Symbol Search */}
            <div className="relative">
              <div className="flex items-center gap-1.5">
                <div className="relative flex-1 min-w-0">
                  <Search className="w-3.5 h-3.5 text-[var(--text-muted)] absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                  <input
                    type="text"
                    value={quickSearch}
                    onChange={(e) => setQuickSearch(e.target.value)}
                    placeholder={t.ares.searchPlaceholder}
                    disabled={elfSymbols.length === 0}
                    className="inst-input pl-8 truncate"
                  />
                </div>
                <button
                  type="button"
                  disabled={elfSymbols.length === 0}
                  onClick={() => setCommandPaletteOpen(true)}
                  className="inst-pill h-[30px] px-2 font-mono disabled:opacity-40 shrink-0"
                >
                  ⌘K
                </button>
              </div>

              {quickResults.length > 0 && (
                <div className="mt-1.5 max-h-44 overflow-y-auto rounded-xl border border-[var(--border-control)] bg-[var(--bg-card)] shadow-xl divide-y divide-[var(--border-card)]">
                  {quickResults.map((sym) => (
                    <button
                      key={`${sym.name}_${sym.address}`}
                      onClick={() => {
                        appController.addMonitoredSymbol(sym);
                        setQuickSearch('');
                      }}
                      className="w-full px-2.5 py-1.5 flex items-center justify-between text-left hover:bg-[var(--bg-hover)] text-xs cursor-pointer"
                    >
                      <div className="min-w-0 pr-2">
                        <div className="font-mono font-medium truncate text-[var(--text-primary)]">
                          {sym.name}
                        </div>
                        <div className="text-[10px] font-mono text-[var(--text-muted)] truncate">
                          {sym.addressHex}{' '}
                          {sym.disambiguationLabel ? `· ${sym.disambiguationLabel}` : ''}
                        </div>
                      </div>
                      <div className="flex items-center gap-1 shrink-0">
                        <span className="px-1.5 py-0.5 rounded text-[10px] font-mono bg-teal-500/12 text-[var(--accent-teal)]">
                          {sym.displayType}
                        </span>
                        <Plus className="w-3.5 h-3.5 text-[var(--accent-teal)]" />
                      </div>
                    </button>
                  ))}
                </div>
              )}
            </div>

            {/* Draggable / Sortable Monitored Variable Slots + Live Tuning */}
            {monitoredSlots.length === 0 ? (
              <div className="px-3 py-4 rounded-xl bg-[var(--bg-inset)]/60 border border-[var(--border-card)] text-[11px] text-[var(--text-muted)] text-center leading-relaxed">
                {t.ares.emptySlots}
              </div>
            ) : (
              <div className="space-y-1.5">
                {monitoredSlots.map((slot, idx) => {
                  const key = `${slot.symbol.name}_${slot.symbol.address}`;
                  const curVal = latestValues[idx];
                  return (
                    <div
                      key={key}
                      draggable
                      onDragStart={() => setDragSlotIdx(idx)}
                      onDragOver={(e) => e.preventDefault()}
                      onDrop={() => {
                        if (dragSlotIdx !== null && dragSlotIdx !== idx) {
                          appController.reorderMonitoredSlots(dragSlotIdx, idx);
                        }
                        setDragSlotIdx(null);
                      }}
                      onDragEnd={() => setDragSlotIdx(null)}
                      className={`p-2.5 rounded-xl border border-[var(--border-card)] bg-[var(--bg-inset)] space-y-2 relative overflow-hidden transition-opacity ${
                        dragSlotIdx === idx ? 'opacity-45' : ''
                      }`}
                    >
                      <div
                        className="absolute left-0 top-0 bottom-0 w-1"
                        style={{ backgroundColor: slot.color }}
                      />
                      <div className="flex items-center justify-between gap-1.5 pl-0.5">
                        <div className="flex items-center gap-1 min-w-0">
                          <GripVertical className="w-3.5 h-3.5 text-[var(--text-muted)] cursor-grab shrink-0" />
                          <span className="px-1.5 py-0.2 rounded text-[10px] font-mono bg-[var(--bg-card)] border border-[var(--border-card)] text-[var(--accent-teal)] shrink-0">
                            {slot.symbol.displayType}
                          </span>
                          <span
                            title={`${slot.symbol.name} @ ${slot.symbol.addressHex}`}
                            className="text-xs font-mono font-semibold truncate text-[var(--text-primary)]"
                          >
                            {slot.symbol.name}
                          </span>
                        </div>
                        <button
                          onClick={() => appController.removeMonitoredSlot(idx)}
                          className="text-[var(--text-muted)] hover:text-rose-400 p-0.5 cursor-pointer shrink-0"
                        >
                          <X className="w-3.5 h-3.5" />
                        </button>
                      </div>

                      <div className="flex items-center justify-between gap-1.5 pl-1">
                        <span className="text-[11px] font-mono text-[var(--text-muted)] tabular-nums truncate">
                          <strong className="text-[var(--text-primary)]">
                            {Number.isFinite(curVal) ? curVal.toFixed(4) : '--'}
                          </strong>
                        </span>

                        <div className="flex items-center gap-1 shrink-0">
                          <input
                            type="number"
                            step="any"
                            placeholder={t.ares.writeValuePlaceholder}
                            value={varInputValues[key] ?? ''}
                            onChange={(e) =>
                              setVarInputValues((prev) => ({ ...prev, [key]: e.target.value }))
                            }
                            onKeyDown={(e) => {
                              if (e.key === 'Enter') {
                                handleWriteVariable(
                                  key,
                                  slot.symbol.address,
                                  slot.symbol.protocolType
                                );
                              }
                            }}
                            className="inst-input h-6 w-20 px-2 text-[11px] font-mono"
                          />
                          <button
                            disabled={!isConnected}
                            onClick={() =>
                              handleWriteVariable(
                                key,
                                slot.symbol.address,
                                slot.symbol.protocolType
                              )
                            }
                            className="inst-pill inst-pill-orange h-6 px-2 disabled:opacity-35"
                          >
                            <SendHorizontal className="w-2.5 h-2.5" />
                            <span>{t.ares.writeBtn}</span>
                          </button>
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}

            <div className="pt-1 flex items-center gap-1.5">
              <div className="flex-1 min-w-0">
                <UnitInput
                  type="number"
                  min={0}
                  max={10000}
                  unit="Hz"
                  value={aresSampleRateHz}
                  onChange={(e) => setAresSampleRateHz(Number(e.target.value))}
                />
              </div>
              <button
                disabled={!isConnected}
                onClick={() =>
                  appController
                    .setMcuSampleRate(aresSampleRateHz)
                    .catch((err) => toast.error(String(err)))
                }
                className="inst-pill inst-pill-active h-[30px] px-3 disabled:opacity-40 shrink-0"
              >
                {t.ares.applyRateBtn}
              </button>
            </div>
          </section>
        )}
      </div>
    </SubWindowShell>
  );
};
