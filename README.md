# ARES Plotter v3 — WebSerial / SWD RTT 实时示波器、Universal VS Code 扩展与 AI 代理调试工作台

**简体中文** | [English](./README_EN.md)

ARES Plotter v3 采用全新 **Monorepo 分层架构**，将核心数据引擎、模块化 UI 组件库、独立 Web/PWA 应用与 **Universal VS Code 原生多标签扩展** 解耦整合。支持 WebSerial、WebUSB/WebHID SWD RTT、离线 Rust/Wasm ELF 变量调参、4 大全新数学与频谱分析仪器、以及双模 WebMCP AI 代理联调。

---

## V3 Monorepo 架构

```text
packages/
├── core/          # @plotter/core — 无 UI 依赖的数据引擎（RingBuffer、协议解析、FFT、虚拟通道、RTT/WebSerial、ELF Wasm、Data Worker）
├── ui/            # @plotter/ui — 共享 React 19 工作台与 7 大仪器面板（支持无框 singlePanel 与 HostBridge 主从协同）
├── web/           # @plotter/web — 独立浏览器 / PWA 入口（100% Standalone 模式，默认打开 sidebar/plot/terminal/quat）
├── vscode-ext/    # serial-plotter-vscode — Universal VS Code 扩展（Desktop Node + Web Worker，原生 Activity Bar + 独立仪器标签页）
└── mcp-bridge/    # 本地 Node.js MCP Bridge（stdio / HTTP / WebSocket 与工作台实时双向联动）
```

---

## V3 四大核心新特性

1. **虚拟运算通道（Virtual Math Channels）**
   - 在左侧「控制与调参 → 虚拟运算轴」中实时定义数学表达式（如 `ch1 + ch2`、`sqrt(ch1^2 + ch2^2)`、三角函数等），支持 `<1ms` 即时语法校验与防抖全量历史回算。
   - 物理通道始终固定在索引 `0 .. N-1`，虚拟通道追加其后，可链式引用前序虚拟通道，无缝接入波形图、XY/3D 轨迹、FFT 与 CSV 导出。
2. **XY 相图与李萨如轨迹仪（XY Trajectory View）**
   - WebGL 硬件加速二维相空间轨迹绘制，支持多组通道对叠加、尾迹长度控制、`1:1` 纵横比锁定、自动缩放适配与实时坐标 HUD。
3. **3D 空间轨迹仪（XYZ Trajectory View）**
   - 基于 Three.js 的三维运动轨迹可视化，支持自定义 X/Y/Z 轴绑定、包围盒网格开关、自动归一化缩放、相机复位与实时三维坐标胶囊。
4. **实时 FFT 频谱分析仪（FFT Spectrum View）**
   - 支持多种窗函数（`Hann`、`Hamming`、`Blackman`、`Flattop`、`Rect`）、线性/dB 幅值切换、去直流偏置（DC Removal）、浏览器/通道时间戳双源、非单调时间戳告警、以及带包围盒碰撞避让与四周边距钳制的 **Top-3 峰值标注**。

---

## 既有核心能力

- **多源接入**：WebSerial 串口（300 ~ 12,000,000 bps）、WebUSB/WebHID ST-Link & CMSIS-DAP 非侵入式 SWD/SEGGER RTT、零 GC 高压 `SIM` 信号源。
- **多协议与 AresPlot 在线调参**：`Default`、`JustFloat`、`FireWater`、`AresPlot`（基于本地 `elf-analyzer-wasm` Rust + Gimli DWARF 解析符号地址，支持拖拽监控槽位与实时写入 MCU 变量/采样率）、`Custom`。
- **零 GC 管线与双模 WebMCP**：Worker `ByteRingBuffer` + Transferable `Float64Array`/`Float32Array` 批次 + 主线程 `ColumnarRingBuffer` + WebGL 极值保峰抽取；同时支持浏览器原生 `navigator.modelContext` 与本地 `npm run mcp:bridge`。
- **中英双语 & 窄屏自适应精修**：所有仪器工具栏单行横滚不竖排折字，静态内联高清 ARES Logo（深浅主题自动切换，VS Code Webview 零 404）。

---

## VS Code 原生多标签扩展用法

扩展采用 **Activity Bar 原生控制面板 + 6 个无框独立仪器 Editor Tab** 的主从协同架构：

- **左侧边栏**：`ARES Plotter → Control & Tuning`（`serialPlotter.sidebar`，`type: "webview"`），内置紧凑原生头（ARES Logo、连接/采样率状态、中/EN 切换、CSV 导出）和 **「仪器标签页 / Instrument Tabs」2×3 快捷按钮网格**。
- **默认打开 3 个原生标签页**：执行 `ARES Plotter: Open Default Instruments`（`serialPlotter.open`）默认打开 `plot`、`terminal`、`quat`（**不默认打开 `xy`/`xyz`/`fft`**，按需从侧栏或命令面板打开）。
- **命令清单**：
  - `serialPlotter.open` — 打开默认 3 个仪器标签页（`ARES: Waveform Scope`、`ARES: Stream Terminal`、`ARES: 3D Attitude`）
  - `serialPlotter.openPlot` — 打开/聚焦波形示波器
  - `serialPlotter.openTerminal` — 打开/聚焦流式终端
  - `serialPlotter.openQuat` — 打开/聚焦 3D 姿态 / 6D 位姿轨迹一体仪表（支持四元数 `WXYZ` / 欧拉角 `RPY`，设置可选 `Pos X/Y/Z` 任意轴即原地升级为 6D 位姿轨迹，保持原有 6 个仪器窗口不膨胀）
  - `serialPlotter.openXy` — 打开/聚焦 XY 轨迹
  - `serialPlotter.openXyz` — 打开/聚焦 3D 轨迹
  - `serialPlotter.openFft` — 打开/聚焦 FFT 频谱
  - `serialPlotter.loadElf` — 加载 `.elf` / `.axf` 固件符号（支持资源管理器右键）
  - `serialPlotter.connectRtt` — 连接 RTT 通道
  - `serialPlotter.exportCsv` — 导出 CSV
- **主从协同与背压保护**：
  - `sidebar` 就绪时优先当选 Leader（否则最早就绪的 Tab）；Leader 独占采集 Worker，Follower 的采集/断开/清空指令通过 `requestRemoteAction` 转发给 Leader。
  - 解码批次经同源 `BroadcastChannel` 零拷贝广播（回退 Host `postMessage` 中继），每客户端拥有独立的 **3 帧滑动窗口 `StreamCoalescer` 背压队列**。
  - 新标签页打开时自动同步共享 Store 状态并从 Leader 拉取最近 `16384` 点历史快照。
  - 全部静态资源（含 ~36KB PNG Logo `assetsInlineLimit: 65536`）内联打包，严格 CSP（无 `'unsafe-eval'`，保留 `'wasm-unsafe-eval'`）且所有面板启用 `retainContextWhenHidden: true`。

---

## 跨扩展公共 API（`SerialPlotterExtensionApi`）

其他 VS Code 扩展可通过以下方式接入：

```ts
import type { SerialPlotterExtensionApi } from 'serial-plotter-vscode';

const ext = vscode.extensions.getExtension('captainkaz.serial-plotter-vscode');
const api = (await ext?.activate()) as SerialPlotterExtensionApi;

await api.openWorkbench({ viewColumn: 'beside', autoConnectRtt: false });
await api.openPanel?.('fft');
await api.loadElf(elfBytes, 'zephyr.elf');
api.ingestExternalStream(chunk, performance.now());
const stats = api.getBackpressureStats();
const fft = await api.getFftReport?.();
```

完整接口定义见 [`packages/vscode-ext/src/api.ts`](packages/vscode-ext/src/api.ts)，包括 `openWorkbench`、`openPanel?`、`loadElf`、`ingestExternalStream`、`suspendHardwareProbe`、`resumeHardwareProbe`、`invokeTool`、`getBackpressureStats`、`openSession?`、`configureMathViews?`、`getChannelStats?`、`getFftReport?`、`getStatus?`。

---

## 构建与测试命令

> **环境要求**：Node.js `>= 22.6`（推荐 Node 22 / 24）。

```bash
# 安装依赖
npm install

# 运行 core 单元测试
npm run test:core

# 运行 vscode-ext 背压与 CSP 测试
npm run test:vscode-ext

# 运行根工作区 Vitest 单元测试
npx vitest run

# 构建全部 V3 产物（core 类型检查 + ui 类型检查 + web 构建 + vscode-ext 扩展与 Webview 构建）
npm run build:v3

# 单独类型检查 vscode-ext（Host + Webview）
npm --prefix packages/vscode-ext run typecheck
npm --prefix packages/vscode-ext run typecheck:webview

# 启动独立 Web 开发服务器 / 本地 MCP Bridge
npm run dev
npm run mcp:bridge
```
