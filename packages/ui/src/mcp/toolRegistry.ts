import {
  AresOriginalType,
  filterElfSymbols,
  formatAckStatus,
  type AresOriginalTypeValue,
  type DataSourceType,
  type Locale,
  type ProtocolType,
  type RttProbeType,
  type ThemeMode,
} from '@plotter/core';
import { appController } from '../controller';
import { availableSources, hardwareOnly } from '../sources';
import {
  evaluateCaptureReadiness,
  type PanelId,
  useAppStore,
} from '../store/useAppStore';

export interface McpJsonSchema {
  type: 'object';
  properties: Record<string, unknown>;
  required?: string[];
  additionalProperties?: boolean;
}

export interface WebMcpToolDefinition {
  name: string;
  description: string;
  inputSchema: McpJsonSchema;
  execute: (args: Record<string, unknown>) => Promise<unknown>;
}

function decodeBase64ToBytes(b64: string): Uint8Array {
  const clean = b64.includes(',') ? b64.split(',').pop()! : b64;
  if (typeof atob === 'function') {
    const bin = atob(clean);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) {
      bytes[i] = bin.charCodeAt(i);
    }
    return bytes;
  }
  const b = (globalThis as { Buffer?: { from(v: string, e: string): ArrayLike<number> } }).Buffer; return b ? Uint8Array.from(b.from(clean, 'base64')) : new Uint8Array(0);
}

function parseHexOrNum(val: unknown): number {
  if (typeof val === 'number') return val >>> 0;
  if (typeof val === 'string') {
    const trimmed = val.trim();
    const parsed = trimmed.toLowerCase().startsWith('0x')
      ? parseInt(trimmed, 16)
      : Number(trimmed);
    if (Number.isFinite(parsed)) return parsed >>> 0;
  }
  throw new Error(`Invalid numeric/hex address value: ${String(val)}`);
}

export function createWebMcpTools(): WebMcpToolDefinition[] {
  return [
    {
      name: 'get_workbench_status',
      description:
        'Get complete real-time status of the ARES Plotter workbench: active data source, connection & recording state, sample rate Hz, buffer usage, active protocol, loaded ELF metadata (including _SEGGER_RTT address and RAM regions), monitored AresPlot variable slots, latest channel values, and capture readiness.',
      inputSchema: {
        type: 'object',
        properties: {},
      },
      execute: async () => {
        const st = useAppStore.getState();
        const readiness = evaluateCaptureReadiness({
          isRecording: st.isRecording,
          dataSource: st.dataSource,
          isConnected: st.isConnected,
          protocol: st.protocol,
          monitoredSlotsCount: st.monitoredSlots.length,
          customParserCode: st.customParserCode,
          simConfig: st.simConfig,
          maxBufferPoints: st.maxBufferPoints,
          locale: st.locale,
        });

        return {
          dataSource: st.dataSource,
          protocol: st.protocol,
          isConnected: st.isConnected,
          isRecording: st.isRecording,
          captureReadiness: readiness,
          sampleRateHz: st.sampleRateHz,
          bufferedPoints: appController.ringBuffer.length,
          maxBufferPoints: st.maxBufferPoints,
          channels: st.channels,
          latestValues: appController.ringBuffer.getLatestValues(),
          ...(!hardwareOnly && { simConfig: st.simConfig }),
          serialConfig: st.serialConfig,
          rttConfig: st.rttConfig,
          rttControlBlock: st.rttControlBlock,
          elfLoaded: st.elfSymbols.length > 0,
          elfSymbolCount: st.elfSymbols.length,
          elfMetadata: st.elfMetadata,
          activeElfId: st.activeElfId,
          maxMonitorSlots: st.maxMonitorSlots,
          monitoredSlots: st.monitoredSlots.map((s) => ({
            slotIndex: s.slotIndex,
            name: s.symbol.name,
            addressHex: s.symbol.addressHex,
            address: s.symbol.address,
            displayType: s.symbol.displayType,
            protocolType: s.symbol.protocolType,
          })),
          quatMapping: st.quatMapping,
          locale: st.locale,
          theme: st.theme,
        };
      },
    },

    {
      name: 'list_authorized_devices',
      description:
        'List previously browser-authorized WebSerial ports, ST-Link WebUSB debuggers, and CMSIS-DAP WebUSB/WebHID debuggers that can be connected automatically without requiring a manual browser picker gesture.',
      inputSchema: {
        type: 'object',
        properties: {},
      },
      execute: async () => {
        const devices = await appController.listAuthorizedHardware();
        return { count: devices.length, devices };
      },
    },

    {
      name: 'configure_datasource',
      description: hardwareOnly
        ? 'Configure UART (webserial) or RTT (rtt) and its hardware parameters.'
        :
        'Select and configure the active data source ("simulated", "webserial", or "rtt") and its parameters (baudRate, framing, ST-Link/CMSIS-DAP probeType, SWD clock, RTT channel & RAM scan range, or simulated signal generator settings).',
      inputSchema: {
        type: 'object',
        properties: {
          dataSource: {
            type: 'string',
            enum: availableSources,
            description: 'Target data source type.',
          },
          maxBufferPoints: {
            type: 'number',
            description: 'Ring buffer point capacity (1000 to 5000000).',
          },
          ...(!hardwareOnly && {
            simChannels: { type: 'number', description: 'Simulated channel count (1..48).' },
            simFrequencyHz: { type: 'number', description: 'Simulated sampling rate in Hz.' },
            simAmplitude: { type: 'number', description: 'Simulated sine wave amplitude.' },
          }),
          // WebSerial options
          baudRate: { type: 'number', description: 'UART baud rate (e.g. 115200, 921600, 2000000).' },
          dataBits: { type: 'number', enum: [7, 8] },
          stopBits: { type: 'number', enum: [1, 2] },
          parity: { type: 'string', enum: ['none', 'even', 'odd'] },
          flowControl: { type: 'string', enum: ['none', 'hardware'] },
          // RTT options
          probeType: {
            type: 'string',
            enum: ['stlink', 'cmsis-dap'],
            description: 'SWD debugger type for SEGGER RTT.',
          },
          swdClockHz: { type: 'number', description: 'SWD clock frequency in Hz (e.g. 4000000).' },
          rttScanMode: { type: 'string', enum: ['auto-elf', 'manual'] },
          ramStartAddress: {
            type: ['number', 'string'],
            description: 'Manual RTT RAM scan start address (e.g. "0x20000000").',
          },
          ramScanSizeKb: { type: 'number', description: 'Manual RTT RAM scan size in KB.' },
          upChannel: { type: 'number', description: 'RTT Up-buffer channel index (MCU -> PC).' },
          downChannel: { type: 'number', description: 'RTT Down-buffer channel index (PC -> MCU).' },
        },
      },
      execute: async (args) => {
        const st = useAppStore.getState();
        if (hardwareOnly && ((args.dataSource !== undefined && !availableSources.includes(String(args.dataSource))) ||
            ['simChannels', 'simFrequencyHz', 'simAmplitude'].some(key => key in args))) {
          throw new Error('Only UART and RTT are available in VS Code.');
        }
        if (args.dataSource) {
          if (st.isRecording) await appController.stopRecording();
          if (st.isConnected && st.dataSource !== 'simulated' && args.dataSource !== st.dataSource) {
            await appController.disconnect();
          }
          st.setDataSource(args.dataSource as DataSourceType);
        }
        if (typeof args.maxBufferPoints === 'number') {
          appController.setMaxBufferPoints(args.maxBufferPoints);
        }
        if (
          args.simChannels !== undefined ||
          args.simFrequencyHz !== undefined ||
          args.simAmplitude !== undefined
        ) {
          appController.updateSimConfig({
            ...(typeof args.simChannels === 'number' ? { numChannels: args.simChannels } : {}),
            ...(typeof args.simFrequencyHz === 'number' ? { frequencyHz: args.simFrequencyHz } : {}),
            ...(typeof args.simAmplitude === 'number' ? { amplitude: args.simAmplitude } : {}),
          });
        }
        st.updateSerialConfig({
          ...(typeof args.baudRate === 'number' ? { baudRate: args.baudRate } : {}),
          ...(args.dataBits === 7 || args.dataBits === 8 ? { dataBits: args.dataBits } : {}),
          ...(args.stopBits === 1 || args.stopBits === 2 ? { stopBits: args.stopBits } : {}),
          ...(typeof args.parity === 'string'
            ? { parity: args.parity as 'none' | 'even' | 'odd' }
            : {}),
          ...(typeof args.flowControl === 'string'
            ? { flowControl: args.flowControl as 'none' | 'hardware' }
            : {}),
        });
        st.updateRttConfig({
          ...(typeof args.probeType === 'string'
            ? { probeType: args.probeType as RttProbeType }
            : {}),
          ...(typeof args.swdClockHz === 'number' ? { swdClockHz: args.swdClockHz } : {}),
          ...(args.rttScanMode === 'auto-elf' || args.rttScanMode === 'manual'
            ? { scanMode: args.rttScanMode }
            : {}),
          ...(args.ramStartAddress !== undefined
            ? { ramStartAddress: parseHexOrNum(args.ramStartAddress) }
            : {}),
          ...(typeof args.ramScanSizeKb === 'number'
            ? { ramScanSize: Math.max(4, args.ramScanSizeKb) * 1024 }
            : {}),
          ...(typeof args.upChannel === 'number' ? { upChannel: args.upChannel } : {}),
          ...(typeof args.downChannel === 'number' ? { downChannel: args.downChannel } : {}),
        });

        const updated = useAppStore.getState();
        return {
          ok: true,
          dataSource: updated.dataSource,
          ...(!hardwareOnly && { simConfig: updated.simConfig }),
          serialConfig: updated.serialConfig,
          rttConfig: updated.rttConfig,
        };
      },
    },

    {
      name: 'connect_device',
      description:
        'Connect to the configured data source. Automatically reuses browser-authorized WebSerial / WebUSB / WebHID hardware without user gesture; if first-time browser permission is needed, displays an authorization banner in the UI.',
      inputSchema: {
        type: 'object',
        properties: {
          deviceId: {
            type: 'string',
            description: 'Optional device ID returned by list_authorized_devices.',
          },
        },
      },
      execute: async (args) => {
        await appController.connect({
          autoSelectAuthorized: true,
          deviceId: typeof args.deviceId === 'string' ? args.deviceId : undefined,
        });
        const st = useAppStore.getState();
        return {
          ok: true,
          isConnected: st.isConnected,
          dataSource: st.dataSource,
          rttControlBlock: st.rttControlBlock,
        };
      },
    },

    {
      name: 'disconnect_device',
      description: 'Stop active capture and disconnect the current serial port or SWD/RTT debugger.',
      inputSchema: {
        type: 'object',
        properties: {},
      },
      execute: async () => {
        await appController.disconnect();
        return { ok: true, isConnected: false };
      },
    },

    {
      name: 'set_protocol',
      description:
        'Switch active framing/parsing protocol ("default", "justfloat", "firewater", "aresplot", or "custom") and optionally update custom JavaScript parser code.',
      inputSchema: {
        type: 'object',
        properties: {
          protocol: {
            type: 'string',
            enum: ['default', 'justfloat', 'firewater', 'aresplot', 'custom'],
          },
          customParserCode: {
            type: 'string',
            description: 'JS function body when protocol is "custom".',
          },
        },
        required: ['protocol'],
      },
      execute: async (args) => {
        const proto = args.protocol as ProtocolType;
        const code = typeof args.customParserCode === 'string' ? args.customParserCode : undefined;
        appController.setProtocol(proto, code);
        return { ok: true, protocol: useAppStore.getState().protocol };
      },
    },

    {
      name: 'list_saved_elfs',
      description:
        'List all persisted ELF firmware files saved in the browser (distinguished by upload timestamp, symbol count, and _SEGGER_RTT address) or activate/delete a saved ELF by ID.',
      inputSchema: {
        type: 'object',
        properties: {
          activateElfId: {
            type: 'string',
            description: 'Optional saved ELF ID to activate immediately.',
          },
          deleteElfId: {
            type: 'string',
            description: 'Optional saved ELF ID to delete.',
          },
        },
      },
      execute: async (args) => {
        if (typeof args.deleteElfId === 'string') {
          await appController.deleteStoredElf(args.deleteElfId);
        }
        if (typeof args.activateElfId === 'string') {
          const ok = await appController.activateStoredElf(args.activateElfId);
          if (!ok) throw new Error(`Saved ELF ID not found: ${args.activateElfId}`);
        }
        const st = useAppStore.getState();
        return {
          activeElfId: st.activeElfId,
          savedElfs: st.storedElfList,
        };
      },
    },

    {
      name: 'load_elf_base64',
      description:
        'Parse and load an MCU .elf firmware binary (passed as Base64) using the local DWARF/ELF WebAssembly analyzer, persist it with upload timestamp, and extract global/struct variables plus _SEGGER_RTT address.',
      inputSchema: {
        type: 'object',
        properties: {
          fileName: { type: 'string', description: 'ELF file name (e.g. "firmware.elf").' },
          base64Data: { type: 'string', description: 'Base64-encoded ELF binary content.' },
          persist: {
            type: 'boolean',
            description: 'Whether to persist into browser ELF history (default: true).',
          },
        },
        required: ['fileName', 'base64Data'],
      },
      execute: async (args) => {
        const bytes = decodeBase64ToBytes(String(args.base64Data));
        const res = await appController.loadElfBytes(String(args.fileName), bytes, {
          persist: args.persist !== false,
        });
        return {
          ok: true,
          ...res,
          metadata: useAppStore.getState().elfMetadata,
        };
      },
    },

    {
      name: 'search_elf_symbols',
      description:
        'Search global variables, static variables, flattened struct members, and array elements parsed from the loaded ELF file.',
      inputSchema: {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            description: 'Substring or regex pattern matching variable name or hex address.',
          },
          useRegex: { type: 'boolean', description: 'Treat query as regular expression.' },
          onlyMonitorable: {
            type: 'boolean',
            description: 'Return only primitive numeric/bool variables supported by AresPlot (default: true).',
          },
          limit: { type: 'number', description: 'Maximum results to return (default: 50).' },
        },
        required: ['query'],
      },
      execute: async (args) => {
        const st = useAppStore.getState();
        if (st.elfSymbols.length === 0) {
          throw new Error('No ELF firmware loaded yet. Load an ELF file first.');
        }
        const results = filterElfSymbols(st.elfSymbols, {
          query: String(args.query || ''),
          useRegex: Boolean(args.useRegex),
          onlyMonitorable: args.onlyMonitorable !== false,
          limit: typeof args.limit === 'number' ? Math.min(500, Math.max(1, args.limit)) : 50,
        });
        return {
          totalElfSymbols: st.elfSymbols.length,
          matchCount: results.length,
          symbols: results.map((s) => ({
            name: s.name,
            addressHex: s.addressHex,
            address: s.address,
            typeName: s.type_name,
            displayType: s.displayType,
            sizeBytes: s.size,
            protocolType: s.protocolType,
            sourceLocation: s.disambiguationLabel,
          })),
        };
      },
    },

    {
      name: 'set_monitored_variables',
      description:
        'Configure the AresPlot monitored variable slots by symbol names (from loaded ELF) or explicit {name, address, originalType} specs. Automatically switches protocol to "aresplot" and transmits CMD_START_MONITOR if recording is active.',
      inputSchema: {
        type: 'object',
        properties: {
          symbolNames: {
            type: 'array',
            items: { type: 'string' },
            description: 'Exact variable names from the loaded ELF (e.g. ["pid.kp", "motor_rpm"]). Pass [] to clear.',
          },
        },
        required: ['symbolNames'],
      },
      execute: async (args) => {
        const st = useAppStore.getState();
        if (st.protocol !== 'aresplot') {
          appController.setProtocol('aresplot');
        }
        const names = Array.isArray(args.symbolNames) ? args.symbolNames.map(String) : [];
        const matched = [];
        const notFound: string[] = [];

        for (const name of names) {
          const sym = st.elfSymbols.find(
            (s) => s.name === name && s.protocolType !== null
          );
          if (sym) matched.push(sym);
          else notFound.push(name);
        }

        if (notFound.length > 0 && matched.length === 0 && names.length > 0) {
          throw new Error(`None of the requested monitorable symbols were found in ELF: ${notFound.join(', ')}`);
        }

        await appController.setMonitoredSymbolsByList(matched);
        return {
          ok: true,
          monitoredCount: useAppStore.getState().monitoredSlots.length,
          notFound,
          slots: useAppStore.getState().monitoredSlots.map((s) => ({
            slotIndex: s.slotIndex,
            name: s.symbol.name,
            addressHex: s.symbol.addressHex,
            displayType: s.symbol.displayType,
          })),
        };
      },
    },

    {
      name: 'write_mcu_variable',
      description:
        'Live-modify an MCU memory variable in real time via AresPlot CMD_SET_VARIABLE (0x02) over UART or SWD/RTT without halting the CPU, and wait for MCU CMD_ACK confirmation. Specify either `symbolName` (looked up in loaded ELF) OR explicit `address` + `originalType`.',
      inputSchema: {
        type: 'object',
        properties: {
          symbolName: {
            type: 'string',
            description: 'Variable name from loaded ELF (e.g. "pid_speed.kp").',
          },
          address: {
            type: ['number', 'string'],
            description: 'Explicit memory address (e.g. "0x20000104") if symbolName is omitted.',
          },
          originalType: {
            type: 'string',
            enum: ['INT8', 'UINT8', 'INT16', 'UINT16', 'INT32', 'UINT32', 'FLOAT32', 'FLOAT64', 'BOOL'],
            description: 'Explicit C type enum if symbolName is omitted.',
          },
          value: {
            type: 'number',
            description: 'New numeric value to write.',
          },
        },
        required: ['value'],
      },
      execute: async (args) => {
        const value = Number(args.value);
        if (!Number.isFinite(value)) {
          throw new Error('value must be a finite number.');
        }

        let targetAddr: number;
        let targetType: AresOriginalTypeValue;

        if (typeof args.symbolName === 'string' && args.symbolName.trim()) {
          const targetSymName = args.symbolName.trim();
          const sym = useAppStore
            .getState()
            .elfSymbols.find((s) => s.name === targetSymName);
          if (!sym || sym.protocolType === null) {
            throw new Error(`Monitorable symbol "${args.symbolName}" not found in loaded ELF.`);
          }
          targetAddr = sym.address;
          targetType = sym.protocolType;
        } else if (args.address !== undefined && typeof args.originalType === 'string') {
          targetAddr = parseHexOrNum(args.address);
          const mapped =
            AresOriginalType[args.originalType as keyof typeof AresOriginalType];
          if (mapped === undefined) {
            throw new Error(`Unsupported originalType: ${args.originalType}`);
          }
          targetType = mapped;
        } else {
          throw new Error('Provide either symbolName OR (address + originalType).');
        }

        const ack = await appController.writeMcuVariable(targetAddr, targetType, value);
        return {
          ok: ack ? ack.status === 0 : true,
          addressHex: `0x${targetAddr.toString(16).toUpperCase().padStart(8, '0')}`,
          writtenValue: value,
          ackReceived: Boolean(ack),
          ackStatus: ack ? formatAckStatus(ack.status) : 'TIMEOUT_NO_ACK',
        };
      },
    },

    {
      name: 'set_mcu_sample_rate',
      description:
        'Send AresPlot CMD_SET_SAMPLE_RATE (0x03) to dynamically adjust MCU telemetry sampling frequency in Hz.',
      inputSchema: {
        type: 'object',
        properties: {
          rateHz: { type: 'number', description: 'Desired MCU sampling frequency in Hz (0 = default/max).' },
        },
        required: ['rateHz'],
      },
      execute: async (args) => {
        const ack = await appController.setMcuSampleRate(Number(args.rateHz));
        return {
          ok: ack ? ack.status === 0 : true,
          rateHz: Number(args.rateHz),
          ackReceived: Boolean(ack),
          ackStatus: ack ? formatAckStatus(ack.status) : 'TIMEOUT_NO_ACK',
        };
      },
    },

    {
      name: 'control_capture',
      description:
        'Start waveform capture ("start"), stop/pause waveform capture ("stop"), or clear both the waveform buffer and serial/RTT terminal ("clear").',
      inputSchema: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['start', 'stop', 'clear'],
          },
        },
        required: ['action'],
      },
      execute: async (args) => {
        switch (args.action) {
          case 'start':
            await appController.startRecording();
            break;
          case 'stop':
            await appController.stopRecording();
            break;
          case 'clear':
            appController.clearBuffer();
            break;
          default:
            throw new Error(`Unknown capture action: ${String(args.action)}`);
        }
        const st = useAppStore.getState();
        return {
          ok: true,
          isRecording: st.isRecording,
          bufferedPoints: appController.ringBuffer.length,
        };
      },
    },

    {
      name: 'get_channel_statistics',
      description:
        'Compute per-channel signal statistics (latest, min, max, mean, std, rms, peakToPeak, sample count) over the entire buffer or the most recent `windowMs` milliseconds. Ideal for evaluating step response, overshoot, steady-state error, and noise.',
      inputSchema: {
        type: 'object',
        properties: {
          windowMs: {
            type: 'number',
            description: 'Optional trailing time window in milliseconds (e.g. 2000 for last 2 seconds).',
          },
        },
      },
      execute: async (args) => {
        const st = useAppStore.getState();
        const names = st.channels.map((c) => c.name);
        const windowMs = typeof args.windowMs === 'number' ? args.windowMs : undefined;
        const stats = appController.ringBuffer.computeStatistics(names, windowMs);
        return {
          sampleRateHz: st.sampleRateHz,
          totalBufferedPoints: appController.ringBuffer.length,
          windowMs: windowMs ?? 'all',
          channels: stats,
        };
      },
    },

    {
      name: 'get_waveform_samples',
      description:
        'Retrieve peak-preserving downsampled time-series waveform arrays from the ring buffer for detailed curve analysis, or trigger a browser CSV file download.',
      inputSchema: {
        type: 'object',
        properties: {
          maxPoints: {
            type: 'number',
            description: 'Maximum downsampled points to return (default: 200, max: 2000).',
          },
          windowMs: {
            type: 'number',
            description: 'Optional trailing time window in milliseconds.',
          },
          triggerBrowserCsvDownload: {
            type: 'boolean',
            description: 'If true, also triggers CSV file download in the browser.',
          },
        },
      },
      execute: async (args) => {
        if (args.triggerBrowserCsvDownload) {
          appController.exportCsv();
        }
        const maxPoints =
          typeof args.maxPoints === 'number'
            ? Math.min(2000, Math.max(10, Math.floor(args.maxPoints)))
            : 200;
        const windowMs = typeof args.windowMs === 'number' ? args.windowMs : undefined;
        const series = appController.ringBuffer.downsample(maxPoints, windowMs);
        const chMeta = useAppStore.getState().channels;

        return {
          pointCount: series.timestamps.length,
          timestampsMs: Array.from(series.timestamps).map((t) => Number(t.toFixed(3))),
          channels: series.channels.map((arr, idx) => ({
            index: idx,
            name: chMeta[idx]?.name || `CH${idx + 1}`,
            values: Array.from(arr).map((v) => (Number.isFinite(v) ? Number(v.toFixed(5)) : null)),
          })),
        };
      },
    },

    {
      name: 'terminal_io',
      description:
        'Read recent lines from the raw UART / SWD-RTT terminal buffer, and/or transmit an ASCII command or HEX byte payload to the connected target device.',
      inputSchema: {
        type: 'object',
        properties: {
          readLinesLimit: {
            type: 'number',
            description: 'Number of recent terminal lines to read (default: 50).',
          },
          sendPayload: {
            type: 'string',
            description: 'Optional command string or HEX bytes to transmit to the device.',
          },
          isHex: {
            type: 'boolean',
            description: 'Interpret sendPayload as hexadecimal bytes (default: false).',
          },
          appendCrLf: {
            type: 'boolean',
            description: 'Append \\r\\n when sending ASCII text (default: true).',
          },
        },
      },
      execute: async (args) => {
        let transmitted = false;
        if (typeof args.sendPayload === 'string' && args.sendPayload.length > 0) {
          await appController.sendRawData(args.sendPayload, {
            hex: Boolean(args.isHex),
            appendCrLf: args.appendCrLf !== false,
          });
          transmitted = true;
        }
        const limit = typeof args.readLinesLimit === 'number' ? args.readLinesLimit : 50;
        return {
          transmitted,
          recentLines: appController.getRecentTerminalLines(limit),
        };
      },
    },

    {
      name: 'configure_ui_workspace',
      description:
        'Control UI workspace presentation: switch language ("zh-CN" / "en-US"), theme ("dark" / "light"), oscilloscope follow/autoY/timeWindow, 3D quaternion WXYZ channel binding, or show/hide/float/reset sub-windows.',
      inputSchema: {
        type: 'object',
        properties: {
          locale: { type: 'string', enum: ['zh-CN', 'en-US'] },
          theme: { type: 'string', enum: ['dark', 'light'] },
          plotFollow: { type: 'boolean' },
          plotAutoY: { type: 'boolean' },
          plotTimeWindowSec: { type: 'number' },
          quaternionBinding: {
            type: 'object',
            properties: {
              enabled: { type: 'boolean' },
              wChannel: { type: 'number' },
              xChannel: { type: 'number' },
              yChannel: { type: 'number' },
              zChannel: { type: 'number' },
            },
          },
          panelVisibility: {
            type: 'object',
            description: 'Map of panelId ("sidebar" | "plot" | "terminal" | "quat") -> boolean.',
          },
          resetLayout: { type: 'boolean' },
        },
      },
      execute: async (args) => {
        const st = useAppStore.getState();
        if (args.locale === 'zh-CN' || args.locale === 'en-US') {
          st.setLocale(args.locale as Locale);
        }
        if (args.theme === 'dark' || args.theme === 'light') {
          st.setTheme(args.theme as ThemeMode);
        }
        if (typeof args.plotFollow === 'boolean') st.setPlotFollow(args.plotFollow);
        if (typeof args.plotAutoY === 'boolean') st.setPlotAutoY(args.plotAutoY);
        if (typeof args.plotTimeWindowSec === 'number') {
          st.setPlotTimeWindowSec(args.plotTimeWindowSec);
        }
        if (args.quaternionBinding && typeof args.quaternionBinding === 'object') {
          st.updateQuatMapping(args.quaternionBinding as Record<string, unknown>);
        }
        if (args.panelVisibility && typeof args.panelVisibility === 'object') {
          const vis = args.panelVisibility as Record<string, unknown>;
          for (const id of ['sidebar', 'plot', 'terminal', 'quat', 'xy', 'xyz', 'fft'] as PanelId[]) {
            if (typeof vis[id] === 'boolean') {
              st.setPanelVisible(id, vis[id] as boolean);
            }
          }
        }
        if (args.resetLayout) {
          st.resetWorkspaceLayout();
        }
        return { ok: true };
      },
    },

    {
      name: 'configure_virtual_channels',
      description:
        'Add, update, remove, or replace virtual math channels (e.g. "sqrt(ch1^2 + ch2^2)", "ch1*ch2-ch3") and trigger history recomputation.',
      inputSchema: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['list', 'add', 'update', 'remove', 'replace'] },
          id: { type: 'string' },
          name: { type: 'string' },
          expression: { type: 'string' },
          enabled: { type: 'boolean' },
          items: { type: 'array', description: 'Array of virtual channel configs when action="replace".' },
        },
        required: ['action'],
      },
      execute: async (args) => {
        const st = useAppStore.getState();
        const action = String(args.action);
        if (action === 'add') {
          st.addVirtualChannel({
            name: typeof args.name === 'string' ? args.name : undefined,
            expression: typeof args.expression === 'string' ? args.expression : 'ch1 + ch2',
            enabled: args.enabled !== false,
          });
        } else if (action === 'update' && typeof args.id === 'string') {
          st.updateVirtualChannel(args.id, {
            ...(typeof args.name === 'string' ? { name: args.name } : {}),
            ...(typeof args.expression === 'string' ? { expression: args.expression } : {}),
            ...(typeof args.enabled === 'boolean' ? { enabled: args.enabled } : {}),
          });
        } else if (action === 'remove' && typeof args.id === 'string') {
          st.removeVirtualChannel(args.id);
        } else if (action === 'replace' && Array.isArray(args.items)) {
          st.setVirtualChannels(args.items as ReturnType<typeof useAppStore.getState>['virtualChannels']);
        }
        if (action !== 'list') {
          appController.compileVirtualChannels({ recomputeHistory: true });
        }
        return { virtualChannels: useAppStore.getState().virtualChannels };
      },
    },

    {
      name: 'configure_xy_xyz',
      description: 'Configure XY 2D trajectory / Lissajous plot or XYZ 3D trajectory plot options.',
      inputSchema: {
        type: 'object',
        properties: {
          xy: {
            type: 'object',
            properties: {
              trailLength: { type: 'number' },
              lockAspect1To1: { type: 'boolean' },
              autoFit: { type: 'boolean' },
              fadeTrail: { type: 'boolean' },
            },
          },
          xyz: {
            type: 'object',
            properties: {
              xChannel: { type: 'number' },
              yChannel: { type: 'number' },
              zChannel: { type: 'number' },
              trailLength: { type: 'number' },
              autoNormalize: { type: 'boolean' },
              showGridBox: { type: 'boolean' },
            },
          },
        },
      },
      execute: async (args) => {
        const st = useAppStore.getState();
        if (args.xy && typeof args.xy === 'object') {
          st.updateXyConfig(args.xy as Record<string, unknown>);
        }
        if (args.xyz && typeof args.xyz === 'object') {
          st.updateXyzConfig(args.xyz as Record<string, unknown>);
        }
        return { xyConfig: useAppStore.getState().xyConfig, xyzConfig: useAppStore.getState().xyzConfig };
      },
    },

    {
      name: 'configure_fft',
      description:
        'Configure FFT spectrum analyzer (timeSource, timestampChannel, timestampUnit, hideTimestampInPlot, fftSize, windowType, removeDc, scaleMode, selectedChannels).',
      inputSchema: {
        type: 'object',
        properties: {
          timeSource: { type: 'string', enum: ['browser', 'channel'] },
          timestampChannel: { type: 'number' },
          timestampUnit: { type: 'string', enum: ['us', 'ms', 's'] },
          hideTimestampInPlot: { type: 'boolean' },
          fftSize: { type: 'number' },
          windowType: { type: 'string', enum: ['hann', 'hamming', 'blackman', 'flattop', 'rect'] },
          removeDc: { type: 'boolean' },
          scaleMode: { type: 'string', enum: ['linear', 'db'] },
          selectedChannels: { type: 'array', items: { type: 'number' } },
        },
      },
      execute: async (args) => {
        useAppStore.getState().updateFftConfig(args as Record<string, unknown>);
        return { fftConfig: useAppStore.getState().fftConfig };
      },
    },

    {
      name: 'get_fft_peaks',
      description:
        'Run FFT analysis with current settings and return estimated sampleRateHz, nonMonotonicWarning, and Top-3 dominant peaks per selected channel.',
      inputSchema: {
        type: 'object',
        properties: {},
      },
      execute: async () => {
        const report = appController.getFftReport();
        return {
          sampleRateHz: Number(report.sampleRateHz.toFixed(3)),
          fftSize: report.fftSize,
          windowType: report.windowType,
          timeSource: report.timeSource,
          removeDc: report.removeDc,
          scaleMode: report.scaleMode,
          nonMonotonicWarning: report.nonMonotonicWarning,
          nonMonotonicCount: report.nonMonotonicCount,
          sampleCount: report.sampleCount,
          channels: report.channels.map((ch) => ({
            channelIndex: ch.channelIndex,
            name: ch.name,
            dcValue: Number(ch.dcValue.toFixed(5)),
            peaks: ch.peaks.map((p) => ({
              frequencyHz: Number(p.frequencyHz.toFixed(3)),
              amplitude: Number(p.amplitude.toFixed(5)),
              db: Number(p.db.toFixed(2)),
            })),
          })),
        };
      },
    },

    {
      name: 'get_channel_stats',
      description: 'Return statistical metrics (count, latest, min, max, mean, std, rms, peakToPeak) for all physical and virtual channels.',
      inputSchema: {
        type: 'object',
        properties: {},
      },
      execute: async () => {
        return { channels: appController.getChannelStats() };
      },
    },
  ];
}
