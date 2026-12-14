# ARES Plotter v2 — WebSerial & SWD/RTT 实时示波与 AI 代理调试工作台

**简体中文** | [English](./README_EN.md)

ARES Plotter v2 是面向嵌入式控制与机器人开发的高性能纯前端（离线可用 PWA）串口 & SWD/RTT 实时波形示波器、ELF 符号级在线调参工具与 **WebMCP** AI 代理联调工作台。无需安装任何桌面客户端或上位机驱动桥，打开现代 Chromium 浏览器（Chrome / Edge）即可直连串口或 ST-Link / CMSIS-DAP 调试器。

---

## 核心特性

### 1. 多源全双工接入（WebSerial + WebUSB / WebHID SWD RTT + 压测信号源）
- **WebSerial 串口**：完整支持自定义/预设波特率（300 ~ 12,000,000 bps）、数据位、停止位、奇偶校验与 RTS/CTS 硬件流控，支持已授权端口免手势自动重连。
- **SWD / SEGGER RTT 免串口直连**：
  - 原生通过 **WebUSB** 直连 **ST-Link V2 / V2-1 / V3**，通过 **WebUSB (CMSIS-DAP v2 Bulk)** 或 **WebHID (CMSIS-DAP v1 HID)** 直连各类 DAPLink 调试器；
  - **非侵入式内存读写**：严格遵守 ARM CoreSight AHB-AP `TAR` `0x400`（1 KB）页边界分块，无需暂停 MCU CPU 即可实时轮询/写入 RAM；
  - **自动定位 `"SEGGER RTT"` 控制块**：若已加载 `.elf` 固件并包含 `_SEGGER_RTT` 符号，直接 $O(1)$ 零扫描命中；否则按 ELF 可写 RAM 段或手动地址区间跨页重叠扫描并校验通道描述符，支持自选上行/下行通道。
- **零 GC 高压模拟信号源 (`SIM`)**：内置多通道正弦+噪声信号与零字符串分配 ASCII 终端数据帧生成器，支持一键压测 40+ 通道 × 1000Hz+ 波形与终端吞吐。

### 2. 多协议解析与本地化 Rust/Wasm ELF 变量监控调参 (`AresPlot`)
- **内置 5 种解析引擎**：`Default`（逗号/空格文本）、`JustFloat`（VOFA+ 二进制浮点，$O(N)$ 零拷贝同步）、`FireWater`（`prefix:v1,v2` 文本）、`AresPlot`（基于 ELF 地址的二进制协议，具备 1 字节滑动窗口错包自愈能力）、`Custom`（自定义 JS 解析函数）。
- **本地内联 `elf-analyzer-wasm`（Rust + Gimli DWARF）**：
  - 纯离线本地编译集成（`crates/elf-analyzer-wasm`），彻底消除远程 CDN 依赖；
  - 递归展开全局变量、静态变量、多层嵌套结构体成员（含 `DW_OP_plus_uconst` 偏移）与数组元素，无 DWARF 调试信息时自动回退 `.symtab` 符号表；
  - 自动提取 `_SEGGER_RTT` 地址与可写 RAM 段区间供 SWD RTT 引擎联动使用；
  - **在线无感调参**：支持拖拽调整监控槽位顺序、实时下发 `CMD_SET_VARIABLE (0x02)` 修改 MCU 内存变量（如 PID 参数）与 `CMD_SET_SAMPLE_RATE (0x03)` 动态调整 MCU 采样频率，并实时接收 `CMD_ACK` 状态确认。

### 3. 硬件加速高性能渲染与 Bento 模块化窗口系统
- **零 GC 环形列式存储 + WebGL 示波器**：
  - Worker 线程采用 `ByteRingBuffer` 与 Transferable `Float64Array`/`Float32Array` 批次零拷贝回传，主线程 `ColumnarRingBuffer` $O(1)$ 写入；
  - WebGL 硬件加速线条流 + 像素桶极值保峰抽取（Min/Max Envelope）+ 空闲 Dirty-Flag 0% CPU/GPU 休眠 + 暂停/继续采集 `NaN` 断点分段（无跨段斜线）；
  - 数据流终端采用 Worker 24 KB 环形背压合并与 `Uint8Array` 原生直写 `xterm.js`（256 项 HEX 查表加速），隐藏终端时自动零字节回传。
- **自由模块化 Bento 工作区**：
  - **控制与调参**、**实时波形示波器**、**数据流终端**、**ARES 3D 姿态仪**（立体拉伸徽章 + 手动绑定唯一 `WXYZ` 四元数通道 + 欧拉角 HUD）四个子窗口均支持顶栏独立开关、停靠态拖拽互换位置、一键弹出为自由拖拽/缩放的悬浮窗及一键重置布局。
- **全量本地持久化与中英双语**：
  - `localStorage` 自动保存全部连接参数、窗口布局、深浅主题与语言（`zh-CN` / `en-US` 热切换）；
  - `IndexedDB` + `localStorage` 自动保存多个历史上传的 `.elf` 固件（带精确上传时间戳区分版本），刷新页面零点击自动恢复上次固件与监控变量槽位。

### 4. 双模 WebMCP — 让 AI Agent 代办一切硬件调试操作
同一套底层 `AppController` 18 项工具同时暴露给两种 MCP 通道：
1. **浏览器原生 WebMCP (`navigator.modelContext` / `window.__ARES_WEBMCP__`)**：遵循 W3C WebMCP 提案，浏览器内建 AI / 扩展可直接发现并调用所有工具。
2. **本地 Node.js MCP Bridge (`packages/mcp-bridge`)**：通过 `stdio` 或 `HTTP POST /mcp` 对接 Claude Code、Antigravity、Cursor、OpenCode 等桌面/CLI Agent，并通过 `ws://127.0.0.1:18923/ws` 与打开的浏览器工作台实时双向联动（额外提供直接从宿主机磁盘加载编译产物的 `load_elf_from_path` 工具）。

---

## 快速开始

### 环境要求
- **Node.js** `>= 22.6`（推荐 Node 22 LTS / Node 24，支持原生 `--experimental-strip-types` 运行 MCP Bridge）
- **浏览器**：Chrome / Edge `>= 119`（支持 WebSerial、WebUSB、WebHID、WebGL2）
- *(可选，仅修改 Rust Wasm 分析器时需要)*：**Rust** (`wasm32-unknown-unknown` target) + `wasm-pack`

### 安装与开发运行

```bash
# 安装依赖
npm install

# 启动本地开发服务器 (默认 http://localhost:5173)
npm run dev

# 运行全量单元测试 (Vitest)
npm run test

# 运行端到端浏览器自动化测试 (Playwright)
npm run test:e2e

# 构建离线可用的纯静态生产包 (输出至 dist/)
npm run build
```

*(若修改了 `crates/elf-analyzer-wasm/src/lib.rs`，可执行 `npm run build:wasm` 重新编译 Wasm 绑定至 `src/wasm/elf_analyzer_pkg`。)*

---

## 连接 AI Agent (WebMCP 配置指南)

1. 在浏览器中打开 ARES Plotter 页面（本地 `http://localhost:5173` 或静态部署地址）。
2. 在你的 AI 编程助手（Claude Code / Antigravity / Cursor 等）的 MCP 配置文件中添加（也可直接点击页面右上角 **`MCP`** 胶囊一键复制）：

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

连接成功后，右上角 `MCP` 指示灯亮起，Agent 可自主执行完整硬件闭环调试：
- `get_workbench_status` / `list_authorized_devices` / `configure_datasource` / `connect_device` / `disconnect_device`
- `load_elf_from_path` / `load_elf_base64` / `manage_saved_elfs` / `search_elf_symbols`
- `set_protocol` / `set_monitored_variables` / `write_mcu_variable` / `set_mcu_sample_rate`
- `control_capture` (`start` / `stop` / `clear`) / `get_channel_statistics` / `get_waveform_samples`
- `terminal_io` / `configure_ui_workspace`

> **浏览器硬件权限说明**：首次连接物理串口或 USB 调试器时，浏览器安全策略要求一次人类点击授权；Agent 调用 `connect_device` 时若发现尚未授权，会在页面顶部弹出醒目的一键授权条，授权一次后后续重连均可由 Agent 全自动无感完成。

---

## 下位机 MCU 接入与 SWD RTT 移植 (`firmware/`)

仓库 [`firmware/`](./firmware) 目录提供了开箱即用的轻量级 C99 下位机协议栈与 `SEGGER_RTT` 移植示例：

- [`firmware/aresplot_mcu.h`](./firmware/aresplot_mcu.h) & [`firmware/aresplot_mcu.c`](./firmware/aresplot_mcu.c)：与传输层解耦的 AresPlot 协议状态机、周期采样器与在线改参实现（零动态内存分配）。
- [`firmware/examples/aresplot_segger_rtt_port.c`](./firmware/examples/aresplot_segger_rtt_port.c)：对接 `SEGGER_RTT` 的完整移植参考：
  1. 将 `SEGGER_RTT.c/.h`、`aresplot_mcu.c/.h` 与 `aresplot_segger_rtt_port.c` 加入你的 STM32 / Cortex-M 工程；
  2. 初始化时调用一次 `aresplot_rtt_port_init()`，在主循环或 1 kHz 任务中调用 `aresplot_rtt_port_poll()`；
  3. 编译保留 `-g` 调试符号，在 ARES Plotter 中选择 **`SWD RTT`** 数据源 + **`AresPlot`** 协议并拖入 `.elf` 文件，即可免串口线实现高速波形监控与在线 PID 调参！

> **Windows USB 驱动提示**：
> - **CMSIS-DAP v1 (HID)**：Windows 免驱，开箱即用。
> - **ST-Link V2/V3 或 CMSIS-DAP v2 (WebUSB)**：若在 Windows 下浏览器提示无法 claim 接口，请确保未同时打开 Keil / STM32CubeProgrammer 独占调试器；对于老款 ST-Link V2，必要时可使用 Zadig 为其绑定标准 WinUSB 驱动。

---

## 目录结构

```text
├── crates/elf-analyzer-wasm/   # 本地化 Rust DWARF/ELF + _SEGGER_RTT & RAM 段提取 Wasm 源码
├── firmware/                   # MCU 端 AresPlot C99 协议栈与 SEGGER RTT 移植示例
├── packages/mcp-bridge/        # 本地 Node.js MCP Bridge (stdio + HTTP /mcp <-> WebSocket)
├── src/
│   ├── components/             # Bento 子窗口 UI、WebGL 示波器、xterm 终端、Three.js 3D 姿态仪
│   ├── core/                   # 零 GC 环形缓冲、协议解析器、WebSerial、ST-Link/DAP SWD & RTT 引擎
│   ├── i18n/                   # 强类型对齐的中英双语词典 (zh-CN / en-US)
│   ├── mcp/                    # 双模 WebMCP 工具集 (navigator.modelContext + Bridge Client)
│   ├── store/                  # Zustand 状态与 localStorage 持久化
│   └── worker/                 # 零拷贝 TypedArray 流解析与背压合并 Web Worker
└── tests/                      # Vitest 单元测试与 Playwright E2E 自动化测试
```
