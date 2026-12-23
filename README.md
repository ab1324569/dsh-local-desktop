# dsh-local-desktop v0.8.1

DeepSeek Harness（DSH）的本机“后台虚拟桌面”插件：在同一个 Windows 的**隐藏桌面对象** `WinSta0\DSHDesktop-Main` 里启动和操作 GUI 程序，**全程不调用 `SwitchDesktop`、不切屏、不全屏**；DSH 页面右下角会显示一个**可拖动、可缩放、可直接操控的小窗实时预览**（像画中画 PiP），用户的主屏幕、鼠标、键盘焦点都不受影响。

> 这是窗口隔离（独立 Win32 desktop object），不是虚拟机，也不是安全边界。独立桌面里的程序与主桌面共享文件系统、剪贴板和用户权限。

## 收录声明

本项目授权 [DSH Plugin](https://dsh-plugin.org/) 收录本仓库，并在该站展示插件信息。

## 安装

从 npm 安装（DSH web profile / 插件中心一键安装）：

```bash
dsh plugin --profile web add dsh-local-desktop
```

也可以从 GitHub 源码安装：

```bash
dsh plugin --profile web add github:ab1324569/dsh-local-desktop
```

桌面版（desktop profile）请参考文末「在真实 DSH 中安装」。

---

## 1. 核心变化

### v0.8.1（相对 v0.8.0）
- **修复调整 CDP 分辨率/画质/端口后预览卡死**：宿主修改配置会递增 `configEpoch` 并主动关闭旧 MJPEG 流，但客户端推流 effect 之前没有监听 `cdpWidth/cdpHeight/cdpQuality/cdpPort`，导致旧 `<img>` 停留在已结束的流上、画面不再刷新。现在这些字段变化会让客户端立即重新连接 `/stream.mjpg`，配置生效后画面继续滚动。

### v0.8.0（相对 v0.7.1）
- **CDP 分辨率 / 画质可调**：`cdpWidth`（320–2560）、`cdpHeight`（180–1600）、`cdpQuality`（20–100）写入 `preview-settings.json`，默认 `960×540 / q60`。小窗工具栏提供分辨率预设（640×360、854×480、960×540、1280×720、1600×900、1920×1080）和画质（40/60/75/90），设置页可填任意合法宽高/画质；修改后立即重连 CDP 并套用新参数（实际输出宽高受页面比例限制，按 `maxWidth×maxHeight` 适配）。
- **隐藏后胶囊位置可调**：右下角“打开虚拟桌面”胶囊可按住拖动到屏幕任意位置（自动夹在视口内），位置保存在浏览器 `localStorage`（`dsh-local-desktop-pill-pos-v1`），刷新/重启后保留；双击胶囊恢复右下角默认位置。
- 测试：`test/client-smoke.mjs` 增加分辨率/画质选择与 POST、胶囊拖动及双击复位的断言；宿主配置校验/持久化已通过隔离冒烟测试。

### v0.7.1（相对 v0.7.0）
- **CDP 降载提速**：screencast 从 1280×720/q80 改为 **960×540/q60**（小窗本身仅约 420×280），实测 B 站视频页从约 12 fps 提升到 **约 48–60 fps**，单帧从约 114 KB 降到约 52–58 KB，明显降低宿主 Node 转发与浏览器 MJPEG 解码压力。
- **MJPEG 背压丢旧帧**：`/stream.mjpg` 在响应写缓冲超过 512 KB 时跳过旧帧，只发最新帧，避免慢客户端导致帧在内存里堆积、延时越滚越高。
- **自动跟随新标签页**：CDP 连接每 ~0.9 秒比对一次 `/json/list`，发现新的活动 page target（例如网页点击后 `target=_blank` 打开的新标签/新页面）会自动切换 screencast 与输入到最新页面，不再卡在旧标签。
- 修复浏览器页面未出首帧时 `stats` 返回 0×0 导致界面显示"实测 0 fps"的问题；静态/未出新帧时显示"CDP 已连接 · 上限 x Hz"。

### v0.7.0（相对 v0.6.1）
- **新增 CDP 浏览器桥接模式**（小窗工具栏 / 设置页选择“CDP 浏览器”）：通过 Chrome DevTools Protocol 控制 Edge/Chrome 页面：
  - **高帧率**：`Page.startScreencast` 直接拿浏览器合成出的 JPEG 帧（v0.7.1 起为 960×540 内、质量 60；v0.7.0 为 1280×720/q80），不走 PrintWindow；动态页实测 60 fps（受上方 Hz 档位限制，静态页只在画面变化时出帧）。
  - **真实可控**：`Input.dispatchMouseEvent` / `Input.dispatchKeyEvent` / `Input.insertText` 注入点击、拖动、滚轮、快捷键、中英文文本；输入直达页面焦点，不再依赖 PostMessage/WM_CHAR。实测单次点击约 8–10 ms、输入约 10 ms。
  - **自动连接/启动**：默认端口 `9222`；先尝试连接已开启远程调试的 Edge/Chrome，没有则通过隐藏桌面 helper 启动 `msedge.exe`/`chrome.exe`（独立 `cdp-profile`，打开必应）。可用配置 `cdpPort`、`cdpBrowserPath` 调整。
  - **只控制网页内容**：CDP screencast 不包含浏览器标签栏、地址栏、原生右键菜单等 chrome UI；网页内所有内容、视频、Web 应用、Canvas 都可点按/输入。
  - 新增路由 `GET /dsh-local-desktop/cdp.jpg`（最近一帧）与对应测试；`/stream.mjpg` 在 CDP 模式下从内存最新帧推流，`/input` 转发给 CDP 桥接；状态里带 `cdp` 连接信息。
- **v0.6.1 的低延时交互继续保留**：标准/高帧率/外部帧源仍使用常驻 helper + `fast:1`。

### v0.6.1（相对 v0.6.0）
- **交互低延时**：原生 helper 新增 `--serve` 常驻 JSON-line 服务，小窗点击 / 键盘 / 快捷键 / 滚轮不再每次 `spawnSync` 起一个 .NET 进程；实测点击由约 250–300 ms 降到约 50–65 ms，`move` 约 15 ms。helper 新增 `fast:1` 模式，交互输入压缩内部 `Thread.Sleep` 间隔（工具调用仍用原稳定节拍）。
- **预热**：小窗展开/`desk_enter`/`/open` 时提前启动并预热输入 helper，避免第一次点击慢；持久进程在插件卸载/重载时清理。
- **拖拽/滚轮更跟手**：小窗拖拽回放时长缩短到 30–110 ms，滚轮合并窗口 100→35 ms。
- **高帧率画质/帧率取舍**：高帧率各档统一输出 37.5%（720×405）并降低 JPEG 质量到 78；在 Edge 最大化窗口上实测约 16–20 fps，仍受 PrintWindow 单帧 45–65 ms 的硬上限约束；界面继续显示实测 fps。

### v0.6.0（相对 v0.5.1）
- **新增三种预览模式**（小窗工具栏和 设置 → 独立桌面 → 预览模式 均可切换，保存在 `~/.dsh/dsh-local-desktop/preview-settings.json`）：
  - **标准**：沿用 PrintWindow 合成 PNG、约 2 fps 的低负载模式，兼容旧行为；
  - **高帧率**：目标帧率可选 **24 / 30 / 60 / 120 / 255 Hz**，helper 改用快速 JPEG 编码 + 按目标帧率节拍连续抓帧，小窗改用长连接 **MJPEG 流**（`/dsh-local-desktop/stream.mjpg`）代替逐帧 fetch；小窗工具栏实时显示实测 fps 和分辨率；
  - **外部帧源**：不抓取隐藏桌面，直接读取外部程序写入的本地图片（PNG / JPG / JPEG / WebP / GIF / BMP，默认 `~/.dsh/dsh-local-desktop/external/frame.png`，路径可在小窗工具栏或设置页填写），以 MJPEG 只读投影到小窗。适合把 Blender 后台 Cycles CPU 渲染、其他渲染器或外部工具按关键阶段输出的图片展示到预览窗，不需要任何桌面捕获。
- **高帧率实现细节**：原生 helper 新增 `format:"jpeg"`、`jpegQuality`、`scale`、`fps`、`statsFile` 参数；按目标帧率自动选择输出分辨率（24→100%，30→85%，60→60%，120→50%，255→37.5%）；最大化且完全遮住屏幕的顶层窗口会跳过底层窗口的 PrintWindow；实时帧率统计写入 `preview-stats.json`。
- **新增路由**：`POST /dsh-local-desktop/config`（校验并保存 `{mode,fps,externalPath}`，即时重启/切换预览通道）、`GET /dsh-local-desktop/stream.mjpg`、`GET /dsh-local-desktop/live.fast.jpg`、`GET /dsh-local-desktop/external-frame`；`/status?light=1` 返回当前 `config`、`fpsChoices`、`stats`。
- **测试**：`test/client-smoke.mjs` 增加模式下拉框、24–255 五档帧率、实测 fps 展示、外部帧源只读路径输入等断言；宿主侧已通过配置校验、外部帧 MJPEG、高帧率 JPEG/MJPEG 与退出清理的隔离冒烟测试。

### v0.5.1（相对 v0.5.0）
- **配色跟随系统**：小窗、胶囊按钮与设置页状态面板通过 `prefers-color-scheme` 自动选择纯色浅色/深色配色，并监听 `matchMedia('(prefers-color-scheme: dark)')` 的 `change` 事件实时切换（浅色：白底 `#ffffff` / 浅灰标题栏 `#f5f5f5` / 深色文字 `#1a1a1a`；深色：`#1b1b1b` / 黑底 `#000000` / 浅色文字 `#ececec`），继续保持无渐变、无光晕的简约纯色风格。
- **更容易重新打开隐藏的小窗**：
  - 隐藏后右下角胶囊文案改为“**打开虚拟桌面**”，并显式设置 `pointer-events: auto`（即使 DSH overlay 容器禁用点击也能点）；
  - 设置 →“独立桌面”面板新增“**打开小窗**”按钮（对应 `POST /open`），与“收起预览”根据状态自动启用/禁用；
  - 小窗“隐藏”按钮与状态面板提示补充了重新打开的方法；`desk_enter`、`desk_switch_desktop(desktop:"virtual")` 或任意视觉类 `desk_*` 工具也会自动展开小窗。
- **交互层指针事件显式声明**：小窗卡片与透明输入层都显式设置 `pointerEvents: 'auto'`，避免覆盖层继承父容器的 `pointer-events: none` 时无法点击。

### v0.5.0（相对 v0.4.1）
- **小窗内用户自己操控**：小窗画面上覆盖一层透明输入层，用户可以直接在预览里点击、右键、拖动、滚轮、按键、组合键和中文输入（含输入法 IME 合成），输入会转发到隐藏桌面：
  - 点击 / 右键 → `click`；按住移动超过 5px → `drag`（`durationMs` 随距离调整）；滚轮按 100ms 合并后 → `scroll`；
  - 键盘特殊键（Enter/Backspace/Tab/Esc/Delete/方向键/Home/End/PageUp/PageDown/Insert/Space/F1–F24）→ `key`；`Ctrl/Alt/Meta` 组合键（复制/粘贴/全选/撤销等）转发为 `key` 组合；可打印字符和中文走文本输入 `type`；
  - 坐标按图片 `object-fit: contain` 实际渲染内容区反算为 0–1000 归一化坐标，自动忽略黑边 letterbox；拖动时超出画面会夹到边缘；点击画面后聚焦输入层会有 1px 蓝色细边框提示。
- **新增宿主路由 `POST /dsh-local-desktop/input`**：仅当 `sticky=true` 时接受 JSON `{action:'click'|'drag'|'scroll'|'type'|'key', ...}`，校验参数后复用后台 helper 的窗口消息命令，并刷新自动收起计时；小窗收起后立即拒绝并返回 `{ok:false,error:'preview is closed'}`，不会重新拉起预览。
- **小窗 UI 改为简约纯色**：去掉深蓝渐变、光晕和多余徽标；纯色深灰标题栏 `#1b1b1b` + 纯黑画面底 `#000000`，30px 标题栏、8px 小圆角、无边框“隐藏”文字按钮，标题栏保留“拖标题移动 · 点击画面操控”提示；可拖动、右下角可缩放保持不变。
- **面板文案与测试更新**：`test/client-smoke.mjs` 覆盖标题栏拖动/夹取、归一化坐标点击、拖动、右键、黑边忽略、按键/组合键、IME 合成、滚轮转发；新增隔离全链路输入测试（`/input` 点击按钮、中文输入、Backspace、Enter、Ctrl+A 替换、滚动、拖拽、右键、关闭后拒绝）。

### v0.4.1（相对 v0.4.0）
- **小窗可拖动**：按住小窗标题栏可拖到屏幕任意位置（自动限制在视口内，窗口缩小也会自动收回），拖右下角仍可自由缩放；点“隐藏”收起。
- **`desk_launch` 自动处理 Low IL 目录**：启动前检测目标 exe 的完整性标签；如果是 Low/Untrusted（例如某些工作区目录下继承 Low Mandatory Label 的 exe），自动复制到 `~/.dsh/dsh-local-desktop/staged/<hash>/`（Medium IL）再启动，结果里返回 `staged:true`、`stagedFrom`、`stagedTo`。同时检测启动后是否立刻退出并返回 `warning/exitCode`。
- **修复收起小窗竞态**：`/live.png` 只读取现有预览，不再顺带启动守护进程；`ensurePreviewDaemon` 要求 `sticky=true`；`/leave`/`desk_leave`/`desk_switch_desktop("main")`/自动超时先清 `sticky` 再停守护进程。客户端延迟到达的 `live.png` 轮询不会再让 preview daemon “复活”。
- **文档补充 DPI 限制**：明确只保证 DPI-aware 应用的截图/坐标一致；DPI-unaware 旧程序在非 100% 缩放下可能错位（见“已知限制”）。

### v0.4.0（相对 v0.3.0）
- **不再切屏**：helper 所有命令都改为后台执行，`SwitchDesktop` 不再出现在任何执行路径上。
- **后台抓图**：`desk_screenshot` / `desk_batch` 末尾截图 / 实时预览都改为枚举隐藏桌面上的可见顶层窗口，按 z-order 用 `PrintWindow(hwnd, hdc, 2)` 逐个抓帧并合成到 1920×1080 深色画布，保存为 PNG。
- **实时预览守护进程**：helper 新增 `preview` 命令，循环后台抓帧并原子替换 `~/.dsh/dsh-local-desktop/live.png`；宿主通过 `POST /dsh-local-desktop/open` / `leave` 启停它。
- **DSH 内小窗预览**：客户端新增 `shell.overlay` 插槽组件 `DesktopPreviewOverlay`：
  - 默认停靠 DSH 右下角，约 420×280，**拖标题栏可移动**、**拖右下角可缩放**（CSS `resize: both`，范围 240×170 ～ 82vw×82vh）；
  - 通过 `/dsh-local-desktop/status?light=1` 轮询是否展开，通过 `/dsh-local-desktop/live.png` 以 Blob 方式拉取实时帧；
  - 右上角“隐藏”按钮调用 `POST /leave` 收起小窗并释放按住的键；
  - 小窗未展开时只在右下角保留一个“独立桌面”小胶囊，点击可手动打开。
- **后台输入**：鼠标点击/悬停/拖拽/滚轮、文本输入、按键、剪贴板复制全部改为向隐藏桌面上的目标窗口发送窗口消息（`PostMessageW` / `SendMessageTimeoutW`），不再使用 `SendInput` / `SetCursorPos`。
- **自动收起**：任何 `desk_*` 视觉类动作都会自动展开小窗；无操作约 120 秒（可配置）后自动收起并释放按键，仍不切屏。
- **移除共享模式降级**：不会再因为 `SwitchDesktop` 失败而擅自改为操作主桌面 `Default`。

---

## 2. 文件结构

| 文件 | 说明 |
| --- | --- |
| `index.js` | 宿主端：注册 28 个 `desk_*` 工具、系统提示、`/dsh-local-desktop/*` 路由、预览守护进程管理、自动收起 watchdog |
| `cdp.js` | CDP 浏览器桥接：连接/自动启动 Edge/Chrome，screencast 取帧，Input.dispatch* 注入鼠标键盘 |
| `client.js` | 客户端：`settings.section` 设置页 + `shell.overlay` 右下角可拖动/可缩放/可操控的简约纯色小窗预览与小胶囊 |
| `panel.html` | 设置页内嵌状态面板（后台状态/最近截图/窗口列表） |
| `bin/desktop-helper.exe` | 编译好的 .NET Framework 4.x 原生助手（约 44 KB） |
| `native/DesktopHelper.cs` | 原生助手源码：桌面对象、`PrintWindow` 合成、`PostMessage` 输入、`preview` 循环 |
| `native/build.ps1` | 用系统自带 `csc.exe` 重新编译 helper |
| `test/client-smoke.mjs` | 客户端插槽/组件冒烟测试 |
| `cordis.patch.yml` / `icon.svg` | DSH 插件补丁与图标 |

---

## 3. 工作原理

### 3.1 隐藏桌面对象
- `CreateDesktopW("DSHDesktop-Main", ...)` 创建独立桌面对象。
- `CreateProcessW` 的 `STARTUPINFO.lpDesktop = "WinSta0\\DSHDesktop-Main"` 让启动的程序显示在隐藏桌面上。
- **不使用** `SwitchDesktop`，因此隐藏桌面永远不会成为当前输入桌面；`screen` 仍可从主显示器读取，用于坐标系映射。

### 3.2 后台抓图（PrintWindow 合成）
在 `Default` 桌面线程里：
1. `EnumDesktopWindows(hiddenDesk)` 拿到隐藏桌面的可见顶层窗口列表（按 z-order 从上到下）。
2. 新建与主屏幕同尺寸（1920×1080）的深色渐变画布（左下角有“虚拟桌面 · 后台运行（不切屏）”水印）。
3. 从 z-order 最底层开始，对每个未最小化窗口：
   - 新建窗口大小的 `Bitmap`，`PrintWindow(hwnd, hdc, 2)`（`PW_RENDERFULLCONTENT`）抓帧；失败则重试 `PrintWindow(..., 0)`；
   - 按窗口屏幕坐标绘制到画布；跳过空标题的 ≤120px 小窗口（IME/输入法悬浮窗等）避免黑块。
4. PNG 先写进 `MemoryStream` 再一次 `File.WriteAllBytes` 落盘，避免半截文件。

实测隐藏桌面上 `Graphics.CopyFromScreen` 会报“句柄无效”，而 `PrintWindow` 可正常抓取全部窗口内容。

### 3.3 后台输入（窗口消息）
不移动真实鼠标、不发送全局按键，而是按坐标命中隐藏桌面的窗口后发消息：

| 动作 | 实现 |
| --- | --- |
| 命中测试 | `WindowList` 找该点最上层可见顶层窗口 → 循环 `ChildWindowFromPointEx(parent, clientPoint, SKIPINVISIBLE\|SKIPDISABLED\|SKIPTRANSPARENT)` 深入子控件；`MapWindowPoints(0, hwnd, ...)` 做屏幕坐标→客户区坐标转换 |
| 点击/双击/三击/右键 | `PostMessageW(target, WM_MOUSEMOVE / WM_LBUTTONDOWN / WM_LBUTTONUP / WM_LBUTTONDBLCLK / …)`，坐标放在 `lParam`，双击/三击用 `WM_*DBLCLK` 序列 |
| 悬停 | `WM_MOUSEMOVE` |
| 拖拽 | 起点命中后发 `WM_*BUTTONDOWN` → 16 步插值 `WM_MOUSEMOVE`（带按键 wParam）→ `WM_*BUTTONUP` |
| 滚轮 | `WM_MOUSEWHEEL`，`wParam = (delta * 120) << 16`，`lParam` 为屏幕坐标 |
| 键盘按键 | 维护一个 `held-keys.json` 记录按下状态和上次点击的焦点窗口；修饰键状态（Shift/Ctrl）会合并到后续鼠标消息的 `wParam`（MK_SHIFT/MK_CONTROL） |
| 文本输入 | 向焦点窗口逐字符 `PostMessageW(WM_CHAR)`，支持中文与换行（`\n` → WM_CHAR 13） |
| 组合键 | `ctrl+c/v/x/z` 分别转成 `WM_COPY` / `WM_PASTE` / `WM_CUT` / `WM_UNDO`；`ctrl+a` 对 Edit 类控件发 `EM_SETSEL(0,-1)`；`alt+f4` 对顶层窗口发 `WM_SYSCOMMAND/SC_CLOSE`；其余组合键发送 `WM_KEYDOWN/WM_KEYUP` 序列 |
| 复制选区 | 向焦点窗口 `SendMessageTimeoutW(WM_COPY)`，轮询共享剪贴板直到内容变化 |

> 注意：在非输入桌面上，`IsWindow()` 对跨进程子窗口句柄可能返回 false，`GetGUIThreadInfo()` 也会失败（错误 5/6）。helper 因此信任自己上次点击保存的焦点窗口句柄；发送输入前先枚举一次隐藏桌面做“暖机”（否则跨桌面首次 `PostMessageW` 可能返回 `ERROR_INVALID_WINDOW_HANDLE (1400)`，导致首个字符丢失），失败时重试一次，仍失败才回退到最上层可见窗口。

### 3.4 小窗预览链路
```
DSH 客户端 DesktopPreviewOverlay
  ├─ 每 1.2s GET /dsh-local-desktop/status?light=1  → 读取 sticky/previewVisible
  ├─ 展开时每 ~450ms GET /dsh-local-desktop/live.png → Blob → objectURL 更新 <img>
  ├─ 按住标题栏拖动小窗（限制在视口内）；拖右下角缩放；标题栏 30px 纯色
  ├─ 点“隐藏” POST /dsh-local-desktop/leave
  ├─ 点右下角胶囊 POST /dsh-local-desktop/open（胶囊文案“打开虚拟桌面”）
  └─ 画面上的透明 textarea 捕获鼠标/滚轮/键盘/IME → POST /dsh-local-desktop/input
宿主 index.js
  ├─ 任何视觉类 desk_* 成功后 sticky=true、启动 preview daemon
  ├─ /input 仅在 sticky=true 时把 click/drag/scroll/type/key 转发给 helper（同步窗口消息）
  ├─ /live.png 仅在 sticky=true 时提供帧，绝不顺带启动 daemon
  ├─ watchdog 每 2s 检查无操作超时（默认 120s）→ 先 sticky=false，再停 daemon、rawCall leave
  └─ helper preview 进程：循环 CaptureBackgroundTo → live.png.tmp → MoveFileExW 原子替换 live.png
```

### 3.5 小窗内直接操控
`client.js` 在预览 `<img>` 上方放了一层全尺寸透明 `<textarea>`（`color: transparent`、`caret-color: transparent`），这样不用切屏也能同时接收焦点、键盘、输入法和指针事件：

| 小窗内的用户操作 | 客户端处理 | `/input` 动作 → helper 命令 |
| --- | --- | --- |
| 左键单击 / 中键 / 右键 | `pointerdown` 记录起点，移动 ≤5px 的 `pointerup` 判为点击；右键由 `contextmenu` 捕获并 `preventDefault` | `click {x,y,button,count:1}` → `click` |
| 按住拖动 | 移动 >5px 后 `pointerup` 发送起止点；指针用 `setPointerCapture` 锁定；超出画面内容时夹到边缘 | `drag {fromX,fromY,toX,toY,button,durationMs}` → `drag` |
| 滚轮 | 原生 `wheel` 监听（`{passive:false}`）阻止 DSH 页面滚动；100ms 合并增量，clamp ±20 | `scroll {x,y,delta}` → `scroll` |
| 特殊键 / F 键 | 无 Ctrl/Alt/Meta 时拦截 Enter/Backspace/Tab/Esc/Delete/方向键/Home/End/PageUp/PageDown/Insert/Space/F1–F24 | `key {keys}` → `key` |
| 组合键 | 拦截 Ctrl/Alt/Meta 组合键并阻止浏览器默认行为；`Meta` 映射为 `ctrl` | `key {keys:'ctrl+a'}` 等 → `key` |
| 英文/符号/中文 | 可打印字符交给 textarea 的 `onChange` 整段转发后清空；IME `compositionstart` 期间暂存，`compositionend` 转发提交文本后清空 | `type {text}` → `type`（逐字符 `WM_CHAR`） |

坐标换算：`normPoint()` 读取 `<img>` 的 `getBoundingClientRect()` 和真实分辨率（回退 1920×1080），按 `object-fit: contain` 计算实际画面矩形与黑边偏移，把鼠标位置映射为 0–1000 归一化坐标。预览第一帧 `ready` 之前不接收输入。宿主 `/input` 只允许小窗打开（`sticky=true`）时调用，成功后会刷新 `lastActivity` 与自动收起计时；关闭后立即返回 `preview is closed`。

### 3.7 预览模式与外部帧源
- **标准模式**（`standard`）：`preview` daemon 每 450 ms 用 PrintWindow 抓取并写 `live.png`，客户端每 450 ms fetch 一次；约 2 fps，CPU 占用低。
- **高帧率模式**（`highfps`）：`preview` daemon 以目标帧率（24/30/60/120/255 Hz 对应间隔 42/33/17/8/4 ms）连续抓帧、保存为 `live.fast.jpg`，并每 500 ms 写 `preview-stats.json`（`frames/elapsedMs/fps/targetFps/lastFrameMs/width/height`）。客户端使用长连接 MJPEG `<img>` 流，不再经过 JS fetch/blob 往返。**实测帧率受 PrintWindow 抓帧耗时限制**：在 Edge 最大化窗口上约 14–19 fps（PrintWindow 单帧约 45–65 ms），所以 60/120/255 Hz 等档位是目标节拍而不是保证值，界面会显示实际 fps；对 GDI 窗口或更小窗口可能更高。255 Hz 不代表 GPU /浏览器能稳定 255 fps。
- **外部帧源模式**（`external`）：宿主不启动抓帧 daemon，`/stream.mjpg` 以所选 fps 轮询读取 `externalPath` 指向的图片（检测 `mtimeMs:size` 变化后才推帧，静态图只推一次），并作为只读画面显示。外部程序应**先写临时文件再原子替换**目标文件；若文件缺失或不合法会保持上一帧/占位。小窗中的透明输入层在该模式下被禁用（`pointer-events:none`），不会向隐藏桌面发送点击/键盘。
- 切换模式或 fps 会在当前小窗打开时重启对应通道；外部路径变化会关闭旧 MJPEG 流并在客户端重新连接。
- **交互延时**：小窗输入走常驻 `desktop-helper.exe --serve`（JSON-line over stdin/stdout），不是每次操作起新进程；`fast:1` 降低内部延时。小窗拖拽目前仍是松手后在隐藏桌面按 30–110 ms 回放（不是实时流式拖拽），滚轮按 35 ms 合并。
- **CDP 模式**：`GET /dsh-local-desktop/stream.mjpg` 以配置的 Hz 档位从内存取最新帧推流（基于 960×540/q60 的 screencast，B 站视频页实测约 48–60 fps，静态页不重复刷；写缓冲超过 512 KB 时丢弃旧帧只保留最新）；`/input` 转到 CDP 输入注入；`mode:"cdp"` 在切换/打开/收起时自动连接或断开 CDP（浏览器进程保留，下次秒连）；自动跟随 `/json/list` 中最新的 page target。浏览器页面坐标按 `document.documentElement.clientWidth/Height` 归一化，忽略浏览器自带的标签栏/地址栏。
- **CDP 分辨率 / 画质**：`cdpWidth × cdpHeight`（默认 960×540）作为 `Page.startScreencast` 的 `maxWidth/maxHeight`，`cdpQuality`（默认 60）作为 JPEG 质量；改这三项会在小窗打开时断开并重连以应用新参数。工具栏和设置页均可调整。
- **隐藏栏（胶囊）位置**：未展开时的小胶囊可拖动；拖动后会阻止这次点击误触“打开”；双击复位右下角；位置本地持久化（纯前端，不占用宿主配置）。

### 3.6 Low Mandatory Label 兼容
如果插件目录所在位置带 Low 完整性标签（例如某些受限工作区），直接运行其中的 `desktop-helper.exe` 会继承 Low IL，向普通应用 `PostMessage` / 写截图可能被拒。宿主每次调用前自动把 helper 复制到 `%USERPROFILE%\.dsh\dsh-local-desktop\bin\desktop-helper.exe`（Medium IL）再运行；源码目录里的 exe 只是母本。

`desk_launch` 也做了同样的处理：启动前用 `GetNamedSecurityInfoW(LABEL_SECURITY_INFORMATION)` 读取目标 exe 的完整性级别（RID < 0x2000 视为 Low/Untrusted），若是低完整性则先把 exe 复制到 `%USERPROFILE%\.dsh\dsh-local-desktop\staged\<路径哈希>\<文件名>`（该目录继承 Medium IL），再用暂存路径启动；返回结果带 `staged: true / stagedFrom / stagedTo`。暂存只复制 exe 单文件：如果程序依赖同目录的 DLL、资源、配置文件，请把整个程序目录放到普通（Medium/High）目录，或先手动复制到 `~/.dsh/dsh-local-desktop/_test/` 再 `desk_launch`。`CreateProcessW` 后如果进程在 `wait_ms` 内就退出，也会返回 `exited: true / exitCode / warning` 以便排查。

---

## 4. 工具清单（28 个）

| 工具 | 作用 |
| --- | --- |
| `desk_status` | 查看后台独立桌面状态、用户当前桌面、屏幕尺寸、可见窗口 |
| `desk_switch_desktop` | `desktop="virtual"` 打开/保持小窗预览；`desktop="main"` 收起小窗并释放按键 |
| `desk_enter` | 准备后台独立桌面并展开小窗预览（可选 `timeout_ms` 自动收起时间） |
| `desk_leave` | 立即隐藏小窗并释放按住的键（不切屏） |
| `desk_launch` | 在后台独立桌面启动 exe/路径/`.lnk`（自动解析快捷方式） |
| `desk_launch_app` | 按开始菜单应用名匹配并启动 |
| `desk_list_apps` | 扫描开始菜单快捷方式（只读） |
| `desk_list_windows` | 列出隐藏桌面可见顶层窗口（标题/pid/坐标/大小） |
| `desk_screenshot` | 后台 `PrintWindow` 合成截图并作为图片附件返回 |
| `desk_click` / `desk_double_click` / `desk_triple_click` / `desk_right_click` | 后台点击（0–1000 归一化坐标） |
| `desk_hover` | 后台鼠标悬停（`WM_MOUSEMOVE`） |
| `desk_drag` | 后台拖拽（分步 `WM_MOUSEMOVE`） |
| `desk_scroll` | 后台滚轮（`WM_MOUSEWHEEL`） |
| `desk_type` | 后台输入文本（`WM_CHAR`，支持中文/换行） |
| `desk_key` / `desk_press` / `desk_hotkey` | 后台发送按键/组合键 |
| `desk_key_down` / `desk_key_up` | 按住/松开按键（修饰键会影响后续点击的 wParam） |
| `desk_get_clipboard` / `desk_set_clipboard` | 读写系统剪贴板 |
| `desk_copy_selection` | 向焦点窗口发 `WM_COPY` 并读取剪贴板变化 |
| `desk_batch` | 一次调用按顺序后台执行最多 40 步动作，末尾自动截图并附图片 |
| `desk_wait` | 等待毫秒，或轮询等待标题包含指定子串的窗口出现 |
| `desk_close` | 向隐藏桌面窗口发送 `WM_CLOSE`（可按 pid 过滤） |

坐标统一为相对截图的 0–1000 归一化值：左上 `(0,0)`，右下 `(1000,1000)`。

---

## 5. 已知限制

- 后台输入基于 `PostMessage` 窗口消息，不是 `SendInput`：
  - Win32 / WinForms / WPF / 传统 Win32 控件实测正常（按钮点击、EDIT 文本输入、中文、Backspace、Enter、`Ctrl+A` 全选替换、`WM_GETTEXT` 均验证通过）；
  - 部分 Chromium / Electron / 自绘控件 / 游戏可能忽略后台鼠标或键盘消息（例如点击无反应、输入不进输入框）。可先确认点中目标控件，或改用 `desk_set_clipboard` + `desk_hotkey("ctrl+v")`；仍不行需如实告知用户。
  - 全局快捷键（如 `win+r`、系统级 `ctrl+shift+esc`）不会触发系统，因为消息只发给目标窗口。
- 小窗内操控的限制：
  - 点击预览画面才会把键盘焦点放到小窗输入层（聚焦时画面边缘有 1px 蓝线）；点标题栏拖动不会改变输入焦点。焦点不在小窗时按键盘不会发送到隐藏桌面。
  - 复制/粘贴（`Ctrl+C/V/X`）走 Windows 系统共享剪贴板，与主桌面共用；`Ctrl+V` 需要剪贴板里已有内容。
  - 双击会在隐藏桌面产生两次单击（不额外合并为 `WM_LBUTTONDBLCLK`）；需要双击的控件请连续点两下，或让模型用 `desk_double_click`。
  - 右键会弹出隐藏桌面目标程序的右键菜单，该菜单也会出现在预览里；按 `Esc` 或点击别处关闭。
  - 小窗输入走常驻 helper `--serve`（一次启动、JSON-line 复用，不再每次 spawn 新进程）；点击约 50–65 ms、move 约 15 ms，连续快速输入按顺序排队；滚轮按 35 ms 合并。
  - 输入法候选窗属于系统 UI，会显示在主桌面上，位置跟随透明 textarea；提交后的中文才会进入隐藏桌面。
  - 浏览器/系统级保留快捷键（如 `Alt+Tab`、`Win` 键）无法被网页可靠拦截，可能仍由主系统处理。
- `PrintWindow` 抓不到某些硬件加速/DirectComposition 窗口的内容（会显示为黑色区域）；这类程序暂无法在预览中正确显示。
- 高帧率模式只是加速抓帧/编码/传输链路，**无法突破 `PrintWindow` 对高负载 GPU 窗口约 45–65 ms 的单帧耗时上限**；界面中的“实测 fps”才是当前窗口真实帧率。要展示 Blender 等渲染内容，请用外部帧源模式投影其 CPU 渲染输出。
- **CDP 只适用于 Chromium/Edge 的网页内容**：不含浏览器标签栏、地址栏、原生下载/权限弹窗、原生右键菜单；Edge/Chrome 需支持远程调试端口。自动启动时浏览器在隐藏桌面运行，需要本机有 Edge 或 Chrome；无法操作非浏览器程序。当前一次只连接一个 page target，点击 `target=_blank` 新开的标签页不会自动接管。
- CDP 默认 `maxWidth=960, maxHeight=540, quality=60`（v0.8.0 起可在工具栏预设或设置页自定义）；如果页面本身不重绘（静态网页）screencast 帧率会显示较低，这是正常按需出帧，不是卡住。
- **DPI：只保证 DPI-aware 应用**的截图和坐标一致。DPI-unaware 的旧 WinForms/MFC 程序在 125%/150% 缩放下，窗口会被 DPI 虚拟化：`PrintWindow` 出来的内容缩在窗口左上角、右侧/底部出现黑块，按截图归一化坐标点击会偏移或点空。解决办法是在目标程序入口调用 `SetProcessDPIAware()` / `SetProcessDpiAwarenessContext()` 或加 DPI-aware manifest；这类程序暂无自动缩放补偿。
- 隐藏桌面上的窗口依然会占用系统资源；`desk_close` 只发关闭请求，不强制结束进程。
- 不是安全沙箱：程序以当前用户权限运行，共享文件系统与剪贴板。

---

## 6. 构建与测试

环境：Windows + .NET Framework 4.x（系统自带 `csc.exe`）+ Node.js 22+。

```powershell
# 重新编译原生助手（输出 bin\desktop-helper.exe）
powershell -NoProfile -ExecutionPolicy Bypass -File .\native\build.ps1

# 语法检查
node --check .\index.js
node --check .\client.js

# 客户端冒烟测试（插槽 + 拖动/夹取 + 小窗点击/拖动/右键/键盘/IME/滚轮）
node .\test\client-smoke.mjs
```

### 在真实 DSH 中安装
1. 将本仓库克隆或下载到任意本地目录（以下记作 `<插件目录>`），例如：
   ```powershell
   git clone https://github.com/ab1324569/dsh-local-desktop.git
   ```
2. 编辑当前 profile 的 `package.json`（桌面版为 `%USERPROFILE%\.dsh\profiles\desktop\package.json`）：
   - 在 `dependencies` 中加入指向本地目录的 `link:` 依赖，例如 `"dsh-local-desktop": "link:../../plugin-backups/dsh-local-desktop"`（把插件放到 `~/.dsh/plugin-backups/` 时），或使用本机绝对路径；
   - 在 `dsh.profile.bundles` 数组末尾加入 `"dsh-local-desktop"`。
3. 确认 profile 的 `cordis.patch.yml` 中**没有**重复的 `dsh-local-desktop` insert 条目（bundle 自带的 `cordis.patch.yml` 已包含它）。
4. 重启 DSH 客户端。右下角应出现“打开虚拟桌面”小胶囊；调用任意 `desk_*` 工具时展开小窗预览，按住小窗标题栏可移动、拖右下角可缩放，点击画面即可在隐藏桌面里直接点击/输入。点“隐藏”收起后，可点右下角“打开虚拟桌面”胶囊、设置 → 独立桌面 →“打开小窗”，或调用 `desk_enter` 重新打开。

环境要求：Windows 10/11、DeepSeek Harness 0.3.0-rc.2 及以上、Node.js 22+、.NET Framework 4.x（Windows 自带）。

### 运行数据
`C:\Users\<你>\.dsh\dsh-local-desktop\`
- `bin\desktop-helper.exe`：运行时 helper 副本（Medium IL）
- `staged\`：从 Low IL 目录 `desk_launch` 时自动暂存的 exe（Medium IL）
- `shots\`：每次 `desk_screenshot` / `desk_batch` 的截图
- `latest.png`：最近一次工具截图
- `live.png`：实时预览帧（由 preview daemon 写入）
- `live.fast.jpg`：高帧率模式的 JPEG 实时帧（由 preview daemon 原子替换写入）
- `preview-stats.json`：高帧率模式的实测帧率/分辨率/单帧耗时统计
- `preview-settings.json`：预览模式配置（`mode` / `fps` / `externalPath`）
- `external\frame.png`：外部帧源的默认图片路径（外部程序可覆盖）
- `cdp-profile\`：CDP 模式自动启动 Edge/Chrome 时使用的独立配置文件目录（含登录状态，勿提交）
- `held-keys.json`：按住的键 + 上次点击的焦点窗口
- `register.log` / `audit.log`：注册与调用审计日志

---

## 7. 可选搭配：通用原生 Windows 程序（子会话）

本插件本身继续保持标准 / 高帧率 / 外部帧源 / CDP 四种预览模式和原有 `desk_*` 工具不变；如果还需要**高帧率、可控、低延时地操作任意原生 Windows 程序**，推荐额外安装独立的 MIT 插件 [@manbaout-08/dsh-virtual-desktop](https://github.com/Jackson-118/dsh-virtual-desktop)（实测 v0.5.38）：

- 使用 Windows 自带的 **Child Session（子会话）**，通过 `ConnectToChildSession` 在同一台电脑上另开一个真实桌面会话；**不需要新建 Windows 账号、不需要装系统、不需要额外激活**，用的还是当前已登录的同一 Windows 账号，同一套已装软件/用户配置/桌面图标。
- 首次使用需要输入一次当前 Windows 账号的密码（不是 PIN）完成本机 RDP 子会话授权；Windows 11 专业版/企业版并开启远程桌面功能（本机 `TermService` 已运行）。
- 提供 `vd_open` / `vd_status` / `vd_screen` / `vd_move` / `vd_click` / `vd_drag` / `vd_scroll` / `vd_type` / `vd_hotkey` / `vd_parallel` / `vd_configure` / `vd_close` / `vd_open_edge` 等工具，画面与键鼠都隔离在子会话里，主桌面可以继续使用。
- 注意：Windows 同一时间只允许一个活动且连接的子会话；子会话仍是同一用户，部分启动项/机器级单例程序可能重复启动（截图/托盘类）；它不是安全沙箱。和本插件是互补关系，建议保持两个插件并存即可，互不替换。

---

## 8. 许可

MIT License，见仓库中的 [LICENSE](./LICENSE)。
