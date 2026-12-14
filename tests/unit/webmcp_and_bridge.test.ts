import 'fake-indexeddb/auto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WebSocket as NodeWebSocket } from 'ws';
import { AresMcpBridgeServer } from '../../packages/mcp-bridge/src/server';
import { appController } from '../../src/core/controller';
import { McpBridgeClient } from '../../src/mcp/bridgeClient';
import { createWebMcpTools } from '../../src/mcp/toolRegistry';
import { registerBrowserWebMcp } from '../../src/mcp/webMcpAdapter';
import { useAppStore } from '../../src/store/useAppStore';

/**
 * Constructs a valid 32-bit Little-Endian ARM ELF binary in memory containing:
 * - `.data` writable RAM section @ 0x20000000 (size 0x100)
 * - `.symtab` + `.strtab` with `_SEGGER_RTT` (@ 0x20000010, 72B), `g_motor_speed` (@ 0x20000060, 4B), `g_bus_voltage` (@ 0x20000064, 4B)
 */
function buildMinimalArm32ElfFixture(): Uint8Array {
  const encoder = new TextEncoder();

  // Section header string table (.shstrtab)
  const shNames = ['\0', '.shstrtab\0', '.data\0', '.strtab\0', '.symtab\0'];
  const shOffsets: number[] = [];
  let shCursor = 0;
  for (const s of shNames) {
    shOffsets.push(shCursor);
    shCursor += encoder.encode(s).length;
  }
  const shstrtab = new Uint8Array(shCursor);
  let p = 0;
  for (const s of shNames) {
    const b = encoder.encode(s);
    shstrtab.set(b, p);
    p += b.length;
  }

  // Symbol string table (.strtab)
  const symNames = ['\0', '_SEGGER_RTT\0', 'g_motor_speed\0', 'g_bus_voltage\0'];
  const symStrOffsets: number[] = [];
  let strCursor = 0;
  for (const s of symNames) {
    symStrOffsets.push(strCursor);
    strCursor += encoder.encode(s).length;
  }
  const strtab = new Uint8Array(strCursor);
  p = 0;
  for (const s of symNames) {
    const b = encoder.encode(s);
    strtab.set(b, p);
    p += b.length;
  }

  // Symbol table (.symtab): 4 entries * 16 bytes (Elf32_Sym)
  // Entry 0: STN_UNDEF
  // Entry 1: _SEGGER_RTT (STB_GLOBAL=1, STT_OBJECT=1 -> info = 0x11, shndx = 2 (.data))
  // Entry 2: g_motor_speed
  // Entry 3: g_bus_voltage
  const symtab = new Uint8Array(4 * 16);
  const symView = new DataView(symtab.buffer);
  const writeSym = (
    idx: number,
    nameOff: number,
    value: number,
    size: number,
    info: number,
    shndx: number
  ) => {
    const base = idx * 16;
    symView.setUint32(base + 0, nameOff, true);
    symView.setUint32(base + 4, value, true);
    symView.setUint32(base + 8, size, true);
    symView.setUint8(base + 12, info);
    symView.setUint8(base + 13, 0);
    symView.setUint16(base + 14, shndx, true);
  };
  writeSym(1, symStrOffsets[1], 0x20000010, 72, 0x11, 2);
  writeSym(2, symStrOffsets[2], 0x20000060, 4, 0x11, 2);
  writeSym(3, symStrOffsets[3], 0x20000064, 4, 0x11, 2);

  const align4 = (n: number) => (n + 3) & ~3;
  const ehdrSize = 52;
  const offShstr = ehdrSize;
  const offData = align4(offShstr + shstrtab.length);
  const dataSize = 0x100;
  const offStrtab = align4(offData + dataSize);
  const offSymtab = align4(offStrtab + strtab.length);
  const offShdr = align4(offSymtab + symtab.length);
  const numSections = 5;
  const shEntSize = 40;
  const totalSize = offShdr + numSections * shEntSize;

  const elf = new Uint8Array(totalSize);
  const view = new DataView(elf.buffer);

  // ELF32 Header
  elf.set([0x7f, 0x45, 0x4c, 0x46, 1, 1, 1, 0], 0); // ELFCLASS32, ELFDATA2LSB, EV_CURRENT
  view.setUint16(16, 2, true); // ET_EXEC
  view.setUint16(18, 40, true); // EM_ARM
  view.setUint32(20, 1, true); // EV_CURRENT
  view.setUint32(24, 0x08000000, true); // e_entry
  view.setUint32(28, 0, true); // e_phoff
  view.setUint32(32, offShdr, true); // e_shoff
  view.setUint32(36, 0x05000000, true); // e_flags (EABI v5)
  view.setUint16(40, ehdrSize, true); // e_ehsize
  view.setUint16(46, shEntSize, true); // e_shentsize = 40
  view.setUint16(48, numSections, true); // e_shnum
  view.setUint16(50, 1, true); // e_shstrndx = 1

  elf.set(shstrtab, offShstr);
  elf.set(strtab, offStrtab);
  elf.set(symtab, offSymtab);

  const writeShdr = (
    idx: number,
    shName: number,
    shType: number,
    shFlags: number,
    shAddr: number,
    shOffset: number,
    shSize: number,
    shLink: number,
    shInfo: number,
    shAlign: number,
    entSize: number
  ) => {
    const b = offShdr + idx * shEntSize;
    view.setUint32(b + 0, shName, true);
    view.setUint32(b + 4, shType, true);
    view.setUint32(b + 8, shFlags, true);
    view.setUint32(b + 12, shAddr, true);
    view.setUint32(b + 16, shOffset, true);
    view.setUint32(b + 20, shSize, true);
    view.setUint32(b + 24, shLink, true);
    view.setUint32(b + 28, shInfo, true);
    view.setUint32(b + 32, shAlign, true);
    view.setUint32(b + 36, entSize, true);
  };

  // 0: SHT_NULL
  writeShdr(0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0);
  // 1: .shstrtab (SHT_STRTAB = 3)
  writeShdr(1, shOffsets[1], 3, 0, 0, offShstr, shstrtab.length, 0, 0, 1, 0);
  // 2: .data (SHT_PROGBITS = 1, SHF_WRITE | SHF_ALLOC = 0x3)
  writeShdr(2, shOffsets[2], 1, 0x3, 0x20000000, offData, dataSize, 0, 0, 4, 0);
  // 3: .strtab (SHT_STRTAB = 3)
  writeShdr(3, shOffsets[3], 3, 0, 0, offStrtab, strtab.length, 0, 0, 1, 0);
  // 4: .symtab (SHT_SYMTAB = 2, link = 3 (.strtab), info = 1 (first global))
  writeShdr(4, shOffsets[4], 2, 0, 0, offSymtab, symtab.length, 3, 1, 4, 16);

  return elf;
}

describe('Dual-Mode WebMCP (navigator.modelContext) & Local Node MCP Bridge', () => {
  beforeEach(() => {
    if (typeof globalThis.WebSocket === 'undefined') {
      (globalThis as unknown as { WebSocket: typeof NodeWebSocket }).WebSocket = NodeWebSocket;
    }
    appController.clearBuffer();
    useAppStore.getState().setDataSource('simulated');
    useAppStore.getState().setProtocol('default');
  });

  afterEach(async () => {
    if (useAppStore.getState().isRecording) {
      await appController.stopRecording();
    }
  });

  it('registers all 17 tools onto navigator.modelContext and window.__ARES_WEBMCP__ and executes status, waveform & UI tools', async () => {
    const tools = createWebMcpTools();
    expect(tools.length).toBe(17);

    const dispose = registerBrowserWebMcp(tools);
    try {
      expect(window.__ARES_WEBMCP__).toBeDefined();
      expect(navigator.modelContext).toBeDefined();
      expect(navigator.modelContext?.listTools?.().length).toBe(17);

      // Push synthetic waveform batch to verify statistics & downsampled waveform queries via WebMCP
      appController.ringBuffer.ensureChannels(2);
      const tsArr = new Float64Array(100);
      const flat = new Float32Array(200);
      for (let i = 0; i < 100; i++) {
        tsArr[i] = i * 10;
        flat[i * 2] = Math.sin(i * 0.1);
        flat[i * 2 + 1] = i * 0.5;
      }
      appController.ringBuffer.pushFlatBatch(tsArr, flat, 100, 2);

      const status = (await navigator.modelContext!.callTool!('get_workbench_status')) as {
        dataSource: string;
        bufferedPoints: number;
      };
      expect(status.dataSource).toBe('simulated');
      expect(status.bufferedPoints).toBe(100);

      const stats = (await navigator.modelContext!.callTool!('get_channel_statistics')) as {
        channels: Array<{ count: number; max: number }>;
      };
      expect(stats.channels.length).toBe(2);
      expect(stats.channels[1].count).toBe(100);
      expect(stats.channels[1].max).toBeCloseTo(49.5, 4);

      const samples = (await navigator.modelContext!.callTool!('get_waveform_samples', {
        maxPoints: 32,
      })) as { pointCount: number; channels: Array<{ values: Array<number | null> }> };
      expect(samples.pointCount).toBeGreaterThan(0);
      expect(samples.channels.length).toBe(2);

      // Workspace UI control via WebMCP
      const uiRes = (await navigator.modelContext!.callTool!('configure_ui_workspace', {
        locale: 'en-US',
        theme: 'light',
        panelVisibility: { quat: false },
      })) as { ok: boolean };
      expect(uiRes.ok).toBe(true);
      expect(useAppStore.getState().locale).toBe('en-US');
      expect(useAppStore.getState().theme).toBe('light');
      expect(useAppStore.getState().panels.quat.visible).toBe(false);
    } finally {
      dispose();
    }
  });

  it('bridges MCP JSON-RPC (initialize, tools/list, tools/call, load_elf_from_path) end-to-end over WebSocket & HTTP /mcp', async () => {
    const server = new AresMcpBridgeServer();
    const port = await server.start(0, '127.0.0.1');
    const tools = createWebMcpTools();
    const client = new McpBridgeClient(tools, `ws://127.0.0.1:${port}/ws`);

    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ares-elf-test-'));
    const elfPath = path.join(tmpDir, 'motor_ctrl_test.elf');
    await fs.writeFile(elfPath, buildMinimalArm32ElfFixture());

    try {
      client.start();

      // Wait for WebSocket registration handshake
      const deadline = Date.now() + 4000;
      while (!server.hasConnectedBrowser && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(server.hasConnectedBrowser).toBe(true);
      await new Promise((r) => setTimeout(r, 40));

      // 1. Test MCP initialize via HTTP POST /mcp
      const initHttpRes = await fetch(`http://127.0.0.1:${port}/mcp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {},
        }),
      });
      expect(initHttpRes.status).toBe(200);
      const initBody = (await initHttpRes.json()) as {
        result: { serverInfo: { name: string } };
      };
      expect(initBody.result.serverInfo.name).toBe('ares-plotter-webmcp-bridge');

      // 2. Test tools/list includes load_elf_from_path + all 17 browser tools = 18 tools
      const listRpc = await server.handleJsonRpc({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/list',
      });
      const listedTools = (listRpc?.result as { tools: Array<{ name: string }> }).tools;
      expect(listedTools.length).toBe(18);
      expect(listedTools.some((t) => t.name === 'load_elf_from_path')).toBe(true);

      // 3. Test load_elf_from_path -> reads local ARM32 ELF, parses via Rust Wasm, extracts _SEGGER_RTT & symbols!
      const loadElfRpc = await server.handleJsonRpc({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'load_elf_from_path',
          arguments: {
            filePath: elfPath,
            persist: true,
          },
        },
      });
      const loadResult = loadElfRpc?.result as {
        isError: boolean;
        content: Array<{ text: string }>;
      };
      expect(loadResult.content[0]?.text && loadResult.isError ? loadResult.content[0].text : '').toBe('');
      const parsedElfInfo = JSON.parse(loadResult.content[0].text) as {
        ok: boolean;
        symbolCount: number;
        rttAddress: number;
        metadata: {
          rtt_symbol_address: number;
          ram_regions: Array<{ address: number; size: number }>;
        };
      };
      expect(parsedElfInfo.ok).toBe(true);
      expect(parsedElfInfo.rttAddress).toBe(0x20000010);
      expect(parsedElfInfo.symbolCount).toBeGreaterThanOrEqual(3);
      expect(parsedElfInfo.metadata.ram_regions.some((r) => r.address === 0x20000000)).toBe(true);

      // 4. Test search_elf_symbols & set_monitored_variables through MCP Bridge
      const searchRpc = await server.handleJsonRpc({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: {
          name: 'search_elf_symbols',
          arguments: { query: 'g_' },
        },
      });
      const searchPayload = JSON.parse(
        (searchRpc?.result as { content: Array<{ text: string }> }).content[0].text
      ) as { matchCount: number; symbols: Array<{ name: string }> };
      expect(searchPayload.matchCount).toBe(2);

      const monitorRpc = await server.handleJsonRpc({
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: {
          name: 'set_monitored_variables',
          arguments: { symbolNames: ['g_motor_speed', 'g_bus_voltage'] },
        },
      });
      const monitorPayload = JSON.parse(
        (monitorRpc?.result as { content: Array<{ text: string }> }).content[0].text
      ) as { ok: boolean; monitoredCount: number };
      expect(monitorPayload.ok).toBe(true);
      expect(monitorPayload.monitoredCount).toBe(2);
      expect(useAppStore.getState().monitoredSlots.length).toBe(2);
    } finally {
      client.stop();
      await server.stop();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
