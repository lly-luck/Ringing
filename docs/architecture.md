# 课间铃 ClassBell 架构说明（v0.1.0）

本文面向后续维护者，说明模块边界、数据流与关键约束。产品功能、安装与使用方式见
仓库根目录的 [README.md](../README.md) 与 [用户手册](user-guide.md)。

## 1. 总体结构

```text
┌──────────────────────────── Tauri 主进程（Rust） ────────────────────────────┐
│                                                                             │
│  lib.rs 启动接线                                                            │
│    ├─ config       配置模型 / 校验 / 迁移 / 原子存储 / 运行时状态 / 导入导出   │
│    ├─ scheduler    时间线生成 + 1 秒 tick + 90 秒宽限 + 已触发/错过持久化      │
│    ├─ audio        内置铃声注册、解码、播放、导入、删除保护                   │
│    ├─ platform     托盘 / 自启 / 窗口 / 通知 / 全屏 overlay                  │
│    └─ commands     IPC 命令 + AppState + 托盘动作接收方（TrayActionSink）     │
│                                                                             │
│  常驻线程：调度 tick（tokio）、音频命令线程、overlay 计时、托盘事件           │
└───────────────▲──────────────────────────────┬──────────────────────────────┘
                │ IPC (invoke)                  │ 事件 (emit)
                │                               ▼
┌───────────────┴─────────────────────────────────────────────────────────────┐
│ React 19 + TypeScript + Ant Design（WebView2）                               │
│  App.tsx 事件桥接 / 路由 / 懒加载                                             │
│  stores/app.ts  zustand 单一状态源                                            │
│  lib/ipc.ts     类型化命令封装                                                │
│  features/*     仪表盘 / 向导 / 课表 / 间隔 / 铃声 / 设置                     │
│  overlay.tsx    独立全屏提醒页面（overlay.html，Vite 多页入口）               │
└─────────────────────────────────────────────────────────────────────────────┘
```

关键原则：

- **调度与音频全部在 Rust 侧**。托盘隐藏、WebView 被回收时仍能准点打铃；窗口重新
  打开时通过 `bootstrap` 刷新 UI。
- **Rust 是运行时状态的唯一写入方**。前端只读 `runtime` 快照，暂停 / 总开关通过
  命令修改；`scheduler::SchedulerEngine` 持有 `RuntimeStore`。
- **契约先行**。前后端共享的类型与命令以 Rust 模型为权威；
  `src/lib/types.ts`、`src/lib/schemas.ts` 与 Rust 模型保持一致。

## 2. Rust 模块

### 2.1 `config/`

| 文件 | 职责 |
|---|---|
| `model.rs` | `AppConfig`、课表 / 间隔 / 铃声 / 通知 / 全屏 / 通用设置模型；内置铃声 id 常量；默认值 |
| `validate.rs` | 业务校验：时间格式、课程重叠、首尾相接、间隔参数、音量/时长、有效期 |
| `store.rs` | `ConfigPaths`；读取 `config.json` → 备份回退；保存前校验 + 备份 + 临时文件原子替换；损坏回退 |
| `runtime.rs` | 当日 fired / missed、暂停日期、最后错误；`RuntimeStore` 原子持久化；跨天重置 |
| `migrate.rs` | `schema_version` 迁移 |
| `export.rs` | 带外层元数据的导出 / 导入（`schema_version` / `app_version` / `exported_at` / `config`） |

数据目录由 Tauri `app_data_dir()` 决定，即 `%APPDATA%\com.classbell.app`。日志目录
由 `lib.rs::log_dir()` 固定在 `%APPDATA%\com.classbell.app\logs`。

### 2.2 `scheduler/`

| 文件 | 职责 |
|---|---|
| `timeline.rs` | 纯函数：把课表或间隔配置转换为当天事件列表（含星期、日期期限、跳过日期、首尾相接合并、同分钟去重） |
| `state.rs` | 状态机：给定 `now` 与事件列表，计算 due / missed / fired；90 秒 grace；启动不补响；时钟前后跳处理 |
| `engine.rs` | 1 秒 tokio tick；持有 `AudioEngine`、`Notifier`、`RuntimeStore`；执行“音频 → 通知 → overlay → 托盘/运行时”副作用；配置变更后 `rebuild()` |

调度语义：

- 事件只触发一次，按事件 key 记录 fired；
- 启动时创建状态机，启动前的事件一律视为已处理，不补响；
- 事件时间晚于 now 90 秒以内补响一次，超过标记 missed；
- 睡眠 / 进程挂起唤醒后按墙钟差与单调时钟漂移补偿，不集中补响；
- 总开关关闭或暂停今天时仍推进事件状态，但不触发副作用，恢复后不补响。

### 2.3 `audio/`

| 文件 | 职责 |
|---|---|
| `library.rs` | 7 个内置铃声静态表（5 WAV + 2 MP3，`include_bytes!` 嵌入）；解码器选择；元数据 |
| `player.rs` | 常驻音频命令线程；`MixerDeviceSink` + 每铃 `Player`；新铃先停旧铃；音量平方映射；短音频循环、长音频截断 + 尾部淡出；设备切换/拔出后重建输出流；失败时系统提示音兜底 |
| `mod.rs` | `AudioEngine` 门面：`play_sound` / `preview_sound` / `stop_current` / `import_sound` / `delete_sound_checked` / `builtin_sounds` |

导入流程：文件对话框 → 解码校验 → 复制到 `sounds/` → 写配置。删除前检查默认 / 课表 /
间隔引用，被引用时返回 `sound_in_use`。音频错误通过 `app://error` 事件上报。

### 2.4 `platform/`

| 文件 | 职责 |
|---|---|
| `tray.rs` | 托盘图标与菜单（状态行、下一铃、打开、暂停今天、总开关、退出）；左键显隐；`TrayActionSink` 把动作交给命令层共用业务函数 |
| `autostart.rs` | `HKCU\...\Run\ClassBell` 写入 / 删除 / 自愈；值格式 `"<exe>" --minimized` |
| `window.rs` | 主窗口显示 / 隐藏 / 切换；关闭拦截为隐藏到托盘；`--minimized` 启动 |
| `notifications.rs` | WinRT 静音 Toast；release AUMID `com.classbell.app`；`ToastNotifier.Setting` 预检查；点击聚焦主窗口 |
| `overlay.rs` | 按需创建唯一全屏窗口（置顶、无边框、跳过任务栏、启动隐藏）；自动关闭 / Esc / 手动关闭统一走事件；单实例 overlay |

### 2.5 `commands/`

`AppState` 持有 `AppHandle`、启动配置、配置加载错误、`ConfigPaths`、`SchedulerEngine`。
所有 IPC 命令在此实现，业务函数同时供托盘 `TrayActionSink` 调用，避免两套逻辑。

主要命令：`bootstrap`、`save_config`、`set_enabled`、`set_paused_today`、
`get_today_timeline`、`get_builtin_sounds`、`preview_sound`、`import_sound`、
`delete_sound`、`export_config`、`import_config`、`preview_overlay`、
`dismiss_overlay`、`test_notification`、`open_data_dir`、`open_log_dir`。

错误统一映射为 `CommandError { code, message }`，前端按错误码显示中文提示。

## 3. 前端结构

| 路径 | 职责 |
|---|---|
| `src/App.tsx` | 订阅后端事件 → `bootstrap`；HashRouter；首次向导重定向；页面按路由懒加载 |
| `src/components/` | `AppLayout`（侧边导航 / 错误与提示 Banner）、主题 Provider、共享组件 |
| `src/stores/app.ts` | zustand：配置、运行时快照、服务端时间、错误 / 提示、初始化与保存动作 |
| `src/lib/ipc.ts` | 类型化 `invoke` 封装 |
| `src/lib/events.ts` | 订阅 `runtime://tick`、`runtime://timeline`、`config://changed`、`app://error`、`tray://hidden` 等 |
| `src/lib/types.ts` / `schemas.ts` | 契约类型与 zod 表单校验 |
| `src/features/dashboard/` | 状态、下一铃倒计时、今日时间线、总开关、暂停今天 |
| `src/features/onboarding/` | 5 步首次向导与预设 |
| `src/features/timetable/` | 课表方案、有效期、跳过日期、课程编辑、实时预览 |
| `src/features/interval/` | 专注 / 休息间隔、有效期、铃声选择 |
| `src/features/sounds/` | 内置 + 自定义铃声、试听、导入、删除保护 |
| `src/features/settings/` | 通用 / 通知 / 全屏 / 时间表 / 数据 / 关于六分区 |
| `src/overlay.tsx` + `overlay.html` | 独立全屏提醒页面，Vite 多页入口 |

UI 状态流：

1. 应用启动 → `subscribeBackendEvents()` → `bootstrap` 拉取配置、运行时、内置铃声；
2. 后端每秒发 `runtime://tick`，前端更新倒计时并推进本地时间线状态；
3. 保存配置 → `save_config` → 后端校验、落盘、重建时间线，发 `config://changed`；
4. 页面本地草稿只在用户点击保存时提交，未保存离开有确认。

## 4. 数据流：一次打铃

```text
tokio 1s tick
  → SchedulerEngine: timeline(now) + state(now)
  → 判定 due
  → AudioEngine.play_sound(sound_id, volume, duration)
  → Notifier.notify(payload)（静音 Toast，失败只上报）
  → overlay::show_overlay(payload)（若启用且类型匹配）
  → tray::update_tray_status(status)
  → RuntimeStore 持久化 fired / missed
  → emit runtime://tick / runtime://timeline
```

任何一步失败都不阻断后续步骤；音频错误写日志并发 `app://error`，界面顶部显示。

## 5. 构建与发布

- 前端：Vite 多页入口（`index.html`、`overlay.html`），`npm run build` → `dist/`。
- 后端：Tauri 2，release profile 开启体积优化；`include_bytes!` 嵌入全部内置铃声。
- 打包：`npm run tauri build` → NSIS `课间铃_0.1.0_x64-setup.exe`（GitHub Release 中
  以 `ClassBell_0.1.0_x64-setup.exe` 命名），`currentUser` 安装；
  `src-tauri/nsis/installer-hooks.nsh` 在卸载后删除 `Run\ClassBell`。
- 图标：`src-tauri/icons/` 由同一份源图生成；产品名 / 内部名 / identifier 见
  `src-tauri/tauri.conf.json`（课间铃 / ClassBell / `com.classbell.app`）。
- 主窗口 `additionalBrowserArgs: "--disable-gpu"`，overlay 创建时也显式传入
  `additional_browser_args("--disable-gpu")`：使用 WebView2 软件渲染，降低
  WebView2 GPU 进程内存（本机约 300MB → 106–193MB）；代价是不使用硬件加速。
  WebView2 要求共用数据目录的 WebView 使用相同参数，二者必须同步修改；若后续
  设备/场景需要 GPU 渲染，需同时移除两处参数并重新评估内存指标。
- 版本：`package.json`、`src-tauri/Cargo.toml`、`tauri.conf.json` 统一为 `0.1.0`。

## 6. 已知限制与后续方向

- 通知点击只在应用运行期间生效；应用退出后点击历史通知不会启动应用。
- 专注助手 / 勿扰无公开 API 可探测，通知可能只进通知中心。
- 系统睡眠期间不调度，只能依赖 90 秒 grace 补响。
- 全屏提醒只在主显示器显示，独占全屏应用可能覆盖。
- 未签名安装包会触发 SmartScreen。
- 主包体积仍约 682 kB（antd 共享依赖），构建有 >500 kB 提示，不影响运行。
- `resume_sound_id`（“继续专注”）在当前时间线合并规则下不可达，v0.1 不宣传该铃声。
- P1 范围（多方案、统计、预备铃、多显示器、自动更新、代码签名）不在 0.1.0。
