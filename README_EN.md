# ARES Plotter v2 — WebSerial & SWD/RTT Real-Time Oscilloscope & WebMCP Workbench

[简体中文](./README.md) | **English**

ARES Plotter v2 is a high-performance, offline-capable PWA real-time oscilloscope, DWARF/ELF symbol-level MCU live tuner, and **WebMCP** AI-agent debugging workbench for embedded control and robotics engineers. Connect directly to UART ports or ST-Link / CMSIS-DAP debuggers from any modern Chromium browser (Chrome / Edge) with zero desktop client installation.

---

## Key Features

### 1. Multi-Transport Full-Duplex Connectivity (WebSerial + WebUSB / WebHID SWD RTT + Simulator)
- **WebSerial UART**: Custom & preset baud rates (300 ~ 12,000,000 bps), data bits, stop bits, parity, and hardware RTS/CTS flow control, with gesture-free auto-reconnection for previously authorized ports.
- **Wire-Free SWD / SEGGER RTT Streaming**:
  - Direct **WebUSB** driver for **ST-Link V2 / V2-1 / V3** and **WebUSB (CMSIS-DAP v2 Bulk) + WebHID (CMSIS-DAP v1 HID)** driver for DAPLink probes;
  - **Non-intrusive live RAM access**: Strictly respects ARM CoreSight AHB-AP `TAR` `0x400` (1 KB) page auto-increment boundaries to read/write target SRAM at runtime without halting the CPU;
  - **Automatic `"SEGGER RTT"` discovery**: Jumps directly in $O(1)$ when `_SEGGER_RTT` is present in the loaded `.elf`, or performs overlap-safe RAM scanning across ELF writable sections / manual address ranges with configurable Up/Down channels.
- **Zero-GC High-Throughput Simulator (`SIM`)**: Multi-channel waveform + zero-string-allocation ASCII terminal frame generator capable of stress-testing 40+ channels @ 1000Hz+.

### 2. Multi-Protocol Engine & Localized Rust/Wasm ELF Live Tuning (`AresPlot`)
- **5 Built-In Protocols**: `Default` (CSV / whitespace ASCII), `JustFloat` (VOFA+ binary FP32 with $O(N)$ sync), `FireWater` (`prefix:v1,v2`), `AresPlot` (address-based binary telemetry with 1-byte sliding-window resynchronization), and `Custom` (user JS parser function).
- **In-Repo `elf-analyzer-wasm` (Rust + Gimli DWARF)**:
  - Built locally from `crates/elf-analyzer-wasm` for 100% offline reliability;
  - Recursively flattens globals, statics, nested C/C++ structs (including `DW_OP_plus_uconst` member locations), and arrays, with automatic `.symtab` fallback when DWARF info is stripped;
  - Extracts `_SEGGER_RTT` symbol address and writable RAM regions automatically;
  - **Real-Time MCU Tuning**: Drag-and-drop monitor slots, live-write MCU memory variables via `CMD_SET_VARIABLE (0x02)` (e.g., PID gains), adjust MCU sampling rate via `CMD_SET_SAMPLE_RATE (0x03)`, and verify `CMD_ACK` responses on the fly.

### 3. Hardware-Accelerated Rendering & Modular Bento Workspace
- **Zero-GC Columnar Ring Buffer + WebGL Oscilloscope**:
  - Worker-side `ByteRingBuffer` + zero-copy `Transferable` `Float64Array`/`Float32Array` batching into an $O(1)$ `ColumnarRingBuffer`;
  - WebGL line stream renderer with peak-preserving pixel-bucket Min/Max decimation, 0% CPU/GPU idle dirty-flag sleep, and `NaN` pause/resume segment breaks;
  - Worker-side 24 KB circular terminal backpressure coalescing + direct `Uint8Array` writes to `xterm.js` (256-entry HEX lookup table) and zero-byte forwarding when the terminal is hidden.
- **Customizable Bento Sub-Windows**:
  - **Controls**, **Waveform Scope**, **Stream Terminal**, and **ARES 3D Attitude** (extruded 3D emblem with manual `WXYZ` channel binding & Euler HUD) can each be independently toggled, swapped via drag-and-drop, popped out into free-floating resizable windows, or reset with one click.
- **Full Persistence & Bilingual UI (`zh-CN` / `en-US`)**:
  - `localStorage` persists all transport configs, workspace layouts, theme, and language;
  - `IndexedDB` + `localStorage` persists multiple uploaded `.elf` firmwares distinguished by upload timestamp, auto-restoring symbols and monitored variable slots on reload.

### 4. Dual-Mode WebMCP — Agent-Ready Hardware Debugging
Exposes 18 unified debugging tools simultaneously over two MCP transports:
1. **Browser-Native WebMCP (`navigator.modelContext` / `window.__ARES_WEBMCP__`)**: Compatible with the W3C WebMCP specification for in-browser AI agents and extensions.
2. **Local Node.js MCP Bridge (`packages/mcp-bridge`)**: Connects desktop/CLI coding agents (Claude Code, Antigravity, Cursor, OpenCode) via standard MCP `stdio` or `HTTP POST /mcp`, bridged live to the browser tab over `ws://127.0.0.1:18923/ws` (including `load_elf_from_path` to push compiled `.elf` builds directly from local disk).

---

## Quick Start

### Prerequisites
- **Node.js** `>= 22.6` (Node 22 LTS or Node 24 recommended)
- **Browser**: Chrome or Edge `>= 119` (WebSerial, WebUSB, WebHID, WebGL2)
- *(Optional, only if modifying Rust Wasm code)*: **Rust** (`wasm32-unknown-unknown`) + `wasm-pack`

### Development & Build

```bash
# Install dependencies
npm install

# Start local dev server (http://localhost:5173)
npm run dev

# Run unit tests (Vitest)
npm run test

# Run end-to-end browser tests (Playwright)
npm run test:e2e

# Build offline-ready static production bundle into dist/
npm run build
```

---

## Connecting AI Agents via WebMCP

1. Open ARES Plotter in Chrome / Edge (`http://localhost:5173` or deployed URL).
2. Add the MCP server to your agent configuration (or click the **`MCP`** pill in the top-right header to copy):

```json
{
  "mcpServers": {
    "ares-plotter": {
      "command": "npm",
      "args": ["run", "mcp:bridge"],
      "cwd": "/path/to/web-serial-plotter"
    }
  }
}
```

Once connected, the agent can inspect status, load local `.elf` builds, search symbols, bind AresPlot monitor variables, start/stop capture, compute overshoot/RMS/steady-state statistics (`get_channel_statistics`), inspect downsampled curves (`get_waveform_samples`), send/read terminal commands, and live-tune MCU parameters autonomously.

---

## MCU Firmware & SEGGER RTT Porting (`firmware/`)

Ready-to-use C99 MCU source files are provided under [`firmware/`](./firmware):
- [`firmware/aresplot_mcu.h`](./firmware/aresplot_mcu.h) & [`firmware/aresplot_mcu.c`](./firmware/aresplot_mcu.c): Zero-malloc transport-agnostic AresPlot protocol engine.
- [`firmware/examples/aresplot_segger_rtt_port.c`](./firmware/examples/aresplot_segger_rtt_port.c): Drop-in `SEGGER_RTT` integration (`aresplot_rtt_port_init()` + `aresplot_rtt_port_poll()`). Compile your firmware with `-g`, select **`SWD RTT`** + **`AresPlot`** in ARES Plotter, drop in your `.elf`, and enjoy high-speed telemetry and live variable tuning over SWD without a UART cable!
