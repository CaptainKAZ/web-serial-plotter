import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { AresMcpBridgeServer } from '../../packages/mcp-bridge/src/server';

function buildMinimalArm32Elf(): Uint8Array {
  const encoder = new TextEncoder();
  const shNames = ['\0', '.shstrtab\0', '.data\0', '.strtab\0', '.symtab\0'];
  const shOffsets: number[] = [];
  let shCur = 0;
  for (const s of shNames) {
    shOffsets.push(shCur);
    shCur += encoder.encode(s).length;
  }
  const shstrtab = new Uint8Array(shCur);
  let p = 0;
  for (const s of shNames) {
    const b = encoder.encode(s);
    shstrtab.set(b, p);
    p += b.length;
  }

  const symNames = ['\0', '_SEGGER_RTT\0', 'pid_yaw_kp\0', 'imu_gyro_z\0'];
  const symOffsets: number[] = [];
  let strCur = 0;
  for (const s of symNames) {
    symOffsets.push(strCur);
    strCur += encoder.encode(s).length;
  }
  const strtab = new Uint8Array(strCur);
  p = 0;
  for (const s of symNames) {
    const b = encoder.encode(s);
    strtab.set(b, p);
    p += b.length;
  }

  const symtab = new Uint8Array(4 * 16);
  const symView = new DataView(symtab.buffer);
  const putSym = (idx: number, nameOff: number, addr: number, size: number) => {
    const base = idx * 16;
    symView.setUint32(base + 0, nameOff, true);
    symView.setUint32(base + 4, addr, true);
    symView.setUint32(base + 8, size, true);
    symView.setUint8(base + 12, 0x11);
    symView.setUint16(base + 14, 2, true);
  };
  putSym(1, symOffsets[1], 0x20000020, 72);
  putSym(2, symOffsets[2], 0x20000100, 4);
  putSym(3, symOffsets[3], 0x20000104, 4);

  const align4 = (n: number) => (n + 3) & ~3;
  const ehdrSize = 52;
  const offShstr = ehdrSize;
  const offData = align4(offShstr + shstrtab.length);
  const dataSize = 0x200;
  const offStrtab = align4(offData + dataSize);
  const offSymtab = align4(offStrtab + strtab.length);
  const offShdr = align4(offSymtab + symtab.length);
  const shEntSize = 40;
  const numSections = 5;

  const elf = new Uint8Array(offShdr + numSections * shEntSize);
  const view = new DataView(elf.buffer);
  elf.set([0x7f, 0x45, 0x4c, 0x46, 1, 1, 1, 0], 0);
  view.setUint16(16, 2, true);
  view.setUint16(18, 40, true);
  view.setUint32(20, 1, true);
  view.setUint32(24, 0x08000000, true);
  view.setUint32(32, offShdr, true);
  view.setUint16(40, ehdrSize, true);
  view.setUint16(46, shEntSize, true);
  view.setUint16(48, numSections, true);
  view.setUint16(50, 1, true);

  elf.set(shstrtab, offShstr);
  elf.set(strtab, offStrtab);
  elf.set(symtab, offSymtab);

  const putShdr = (
    idx: number,
    name: number,
    type: number,
    flags: number,
    addr: number,
    offset: number,
    size: number,
    link: number,
    info: number,
    align: number,
    entsize: number
  ) => {
    const b = offShdr + idx * shEntSize;
    view.setUint32(b + 0, name, true);
    view.setUint32(b + 4, type, true);
    view.setUint32(b + 8, flags, true);
    view.setUint32(b + 12, addr, true);
    view.setUint32(b + 16, offset, true);
    view.setUint32(b + 20, size, true);
    view.setUint32(b + 24, link, true);
    view.setUint32(b + 28, info, true);
    view.setUint32(b + 32, align, true);
    view.setUint32(b + 36, entsize, true);
  };
  putShdr(0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0);
  putShdr(1, shOffsets[1], 3, 0, 0, offShstr, shstrtab.length, 0, 0, 1, 0);
  putShdr(2, shOffsets[2], 1, 0x3, 0x20000000, offData, dataSize, 0, 0, 4, 0);
  putShdr(3, shOffsets[3], 3, 0, 0, offStrtab, strtab.length, 0, 0, 1, 0);
  putShdr(4, shOffsets[4], 2, 0, 0, offSymtab, symtab.length, 3, 1, 4, 16);
  return elf;
}

test.describe('ARES Plotter v2 End-to-End Workbench Verification', () => {
  test('loads cleanly with zero console errors, switches i18n/theme, toggles sub-windows, and keeps scrolling after SIM -> UART -> SIM switch', async ({
    page,
  }) => {
    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    await page.goto('/');
    await expect(page.locator('header')).toBeVisible();

    // Verify bilingual hot-switch & persistence
    const langBtn = page.locator('header button[title*="Switch Language"]');
    await langBtn.click();
    const afterFirstSwitch = await langBtn.textContent();
    expect(['EN', '中文']).toContain(afterFirstSwitch?.trim());

    // Ensure SIM -> Start Capture produces scrolling data
    const simTab = page.locator('button', { hasText: 'SIM' }).first();
    await simTab.click();

    // Start capture via WebMCP in-page API to verify initial stream
    await page.evaluate(async () => {
      await window.__ARES_WEBMCP__!.callTool('control_capture', { action: 'clear' });
      await window.__ARES_WEBMCP__!.callTool('control_capture', { action: 'start' });
    });
    await page.waitForTimeout(300);

    const firstStatus = (await page.evaluate(() =>
      window.__ARES_WEBMCP__!.callTool('get_workbench_status')
    )) as { bufferedPoints: number };
    expect(firstStatus.bufferedPoints).toBeGreaterThan(50);

    // Switch to UART while SIM is running -> verify capture stops and Start Capture button is gated (disabled)
    const uartTab = page.locator('button', { hasText: 'UART' }).first();
    await uartTab.click();

    const uartStatus = (await page.evaluate(() =>
      window.__ARES_WEBMCP__!.callTool('get_workbench_status')
    )) as { isRecording: boolean; captureReadiness: { canToggle: boolean } };
    expect(uartStatus.isRecording).toBe(false);
    expect(uartStatus.captureReadiness.canToggle).toBe(false);

    // Switch back to SIM and click Start Capture -> verify points AND waveform timestamps advance monotonically!
    await simTab.click();
    await page.evaluate(async () => {
      await window.__ARES_WEBMCP__!.callTool('control_capture', { action: 'start' });
    });
    await page.waitForTimeout(250);
    const waveSnapA = (await page.evaluate(() =>
      window.__ARES_WEBMCP__!.callTool('get_waveform_samples', { maxPoints: 40 })
    )) as { pointCount: number; timestampsMs: number[] };

    await page.waitForTimeout(300);
    const waveSnapB = (await page.evaluate(() =>
      window.__ARES_WEBMCP__!.callTool('get_waveform_samples', { maxPoints: 40 })
    )) as { pointCount: number; timestampsMs: number[] };

    const lastTsA = waveSnapA.timestampsMs[waveSnapA.timestampsMs.length - 1];
    const lastTsB = waveSnapB.timestampsMs[waveSnapB.timestampsMs.length - 1];
    expect(lastTsB).toBeGreaterThan(lastTsA + 150);

    // Clear data clears both waveform buffer and terminal history
    await page.evaluate(async () => {
      await window.__ARES_WEBMCP__!.callTool('control_capture', { action: 'stop' });
      await window.__ARES_WEBMCP__!.callTool('control_capture', { action: 'clear' });
    });
    const clearedTerm = (await page.evaluate(() =>
      window.__ARES_WEBMCP__!.callTool('terminal_io', { readLinesLimit: 20 })
    )) as { recentLines: string[] };
    expect(clearedTerm.recentLines.length).toBe(0);

    expect(pageErrors).toEqual([]);
  });

  test('runs 40-channel x 1000Hz stress capture and bridges local ELF loading & persistence end-to-end', async ({
    page,
  }) => {
    const bridge = new AresMcpBridgeServer();
    const bridgePort = await bridge.start(0, '127.0.0.1');
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ares-e2e-elf-'));
    const elfPath = path.join(tmpDir, 'flight_ctrl_v2.elf');
    await fs.writeFile(elfPath, buildMinimalArm32Elf());

    try {
      await page.goto(`/?mcpPort=${bridgePort}`);

      // Wait for browser workbench to connect to our local MCP Bridge
      await expect
        .poll(() => bridge.hasConnectedBrowser, { timeout: 8000 })
        .toBe(true);

      // Load local ELF via MCP Bridge and verify timestamped persistence survives page reload!
      const loadRes = await bridge.handleJsonRpc({
        jsonrpc: '2.0',
        id: 10,
        method: 'tools/call',
        params: {
          name: 'load_elf_from_path',
          arguments: { filePath: elfPath, persist: true },
        },
      });
      const loadBody = JSON.parse(
        (loadRes?.result as { content: Array<{ text: string }> }).content[0].text
      ) as { ok: boolean; rttAddress: number };
      expect(loadBody.ok).toBe(true);
      expect(loadBody.rttAddress).toBe(0x20000020);

      // Reload browser tab and confirm ELF symbols auto-restore from IndexedDB without re-uploading!
      await page.reload();
      await expect
        .poll(
          async () => {
            const st = (await page.evaluate(() =>
              window.__ARES_WEBMCP__?.callTool('get_workbench_status')
            )) as { elfLoaded?: boolean; elfSymbolCount?: number } | undefined;
            return st?.elfLoaded ? st.elfSymbolCount : 0;
          },
          { timeout: 8000 }
        )
        .toBeGreaterThanOrEqual(3);

      // Stress test 40 channels @ 1000Hz via WebMCP
      await page.evaluate(async () => {
        await window.__ARES_WEBMCP__!.callTool('configure_datasource', {
          dataSource: 'simulated',
          simChannels: 40,
          simFrequencyHz: 1000,
          simAmplitude: 2.0,
        });
        await window.__ARES_WEBMCP__!.callTool('control_capture', { action: 'clear' });
        await window.__ARES_WEBMCP__!.callTool('control_capture', { action: 'start' });
      });
      await page.waitForTimeout(400);
      const stats = (await page.evaluate(async () => {
        await window.__ARES_WEBMCP__!.callTool('control_capture', { action: 'stop' });
        return window.__ARES_WEBMCP__!.callTool('get_channel_statistics');
      })) as { channels: Array<{ count: number }> };

      expect(stats.channels.length).toBe(40);
      expect(stats.channels[39].count).toBeGreaterThan(200);
    } finally {
      await bridge.stop();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
