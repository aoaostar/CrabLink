# CrabLink

轻量、专注的 **RDP 远程桌面客户端**，基于 Tauri 2、Rust、IronRDP 与 React 构建，面向 Windows 桌面。

## 核心特性

- **原生 RDP 协议栈**：基于 IronRDP 在 Rust 进程中执行连接、认证与图形解码，支持 NLA/TLS 安全协商与证书指纹校验。
- **高性能画面与输入**：本地二进制 WebSocket 脏矩形传输、自绘 Canvas 渲染、键鼠映射与动态分辨率/DPI 自适应（含远端分辨率重试对账）。
- **多标签与独立窗口**：会话支持主窗口多标签、拖出为独立窗口以及跨窗口拖拽合并；迁移标签时 RDP 会话保持不断线，不重复建立远程连接。
- **剪贴板与数据导入**：支持剪贴板文本同步、1Remote 连接数据导入预览与选择性导入。
- **连接管理效率工具**：标签筛选与固定标签（单选筛选）、标签右键重命名/删除、连接右键菜单（重连/编辑/分窗/关闭）、多选与批量连接/批量标签/批量删除。
- **窗口体验**：无边框窗口（双击空白最大化、置顶、全屏）、系统托盘与关闭行为可配置（最小化到托盘或退出）、全局唤起快捷键、自动恢复主窗口尺寸与位置。
- **明暗主题切换**：shadcn 原生组件与 neutral 色板，支持基于 View Transitions API 的 Vben 风格明暗切换动画（亮色向外扩散、暗色反向收拢，自动兼容减少动态效果）。
- **自动更新**：集成 `tauri-plugin-updater`，后台定期检查并支持安装版被动更新；同时提供 NSIS 安装版与单文件免安装绿色版。
- **本地安全存储**：连接配置保存在本地 SQLite，密码经加密后入库并支持系统凭据保管，不下发到外部网页端。历史非 RDP 记录非破坏性兼容保留。

## 技术栈

| 层 | 技术 |
| --- | --- |
| 桌面运行时 | Tauri 2（无边框窗口、托盘、全局快捷键、opener、dialog、updater） |
| 后端与协议 | Rust（IronRDP、SQLx + SQLite、Axum 本地 WS 网关、Tokio、AES-GCM） |
| 前端 UI | React 19、TypeScript、Vite 8、Tailwind CSS v4、shadcn（Base UI，preset `base-nova`）、lucide-react |
| 测试 | Vitest、Testing Library（jsdom） |

## 目录结构

```text
CrabLink/
├── .github/workflows/release.yml   # Windows 发版流水线（NSIS 安装版 + 绿色单文件版 + latest.json）
├── src/                            # 前端源码（React + TypeScript）
│   ├── components/                 # 业务组件与 shadcn ui 组件（ui/* 保持 CLI 上游原版）
│   ├── lib/                        # 设置、主题过渡、通知、标签工具等纯逻辑模块
│   ├── rdp/                        # 会话协议消息与键位映射
│   ├── App.tsx                     # 主窗口连接管理与会话编排
│   └── main.tsx                    # 应用入口
├── src-tauri/                      # Rust 桌面端与协议实现
│   ├── capabilities/               # Tauri 窗口与插件权限声明
│   ├── icons/                      # 应用图标及图标源文件
│   ├── migrations/                 # SQLite 数据库迁移
│   ├── src/                        # 命令、存储、凭据加密、托盘、updater 与 RDP 网关
│   ├── Cargo.toml
│   └── tauri.conf.json
├── index.html
├── package.json
├── pnpm-lock.yaml
├── components.json                 # shadcn 配置
├── tsconfig.json
└── vite.config.ts
```

## 环境要求

- Windows 10 / 11（已安装 Microsoft Edge WebView2 Runtime）
- Node.js 24（见 `.nvmrc`）
- pnpm `12.31.0`（由 `package.json` 的 `packageManager` 字段声明）
- Rust stable（见 `src-tauri/rust-toolchain.toml`）

## 本地开发

```bash
# 安装前端依赖
pnpm install --frozen-lockfile

# 启动 Tauri 开发模式（前端 dev server 监听 http://127.0.0.1:5174）
pnpm tauri dev
```

其他常用命令：

```bash
pnpm test        # 运行前端单元测试（Vitest）
pnpm typecheck   # TypeScript 类型检查
pnpm build       # 类型检查并构建前端生产产物到 dist/
```

## 构建与打包

**重要：桌面发布包必须通过 Tauri CLI 构建，不要直接裸跑 `cargo build --release`。** `tauri` 默认未开启 `custom-protocol` feature，裸跑 Cargo 得到的是 dev 模式二进制，会尝试加载 `http://127.0.0.1:5174` 而无法正常显示内嵌页面。

### NSIS 安装版（含自动更新产物）

```bash
export TAURI_SIGNING_PRIVATE_KEY=/path/to/crablink-updater.key
export TAURI_SIGNING_PRIVATE_KEY_PASSWORD=""   # 空密码则留空
pnpm tauri build --bundles nsis
```

### 单文件免安装绿色版

```bash
pnpm build
pnpm exec tauri build --ci --no-bundle -c '{"build":{"beforeBuildCommand":""}}'
```

绿色版可执行文件位于 `src-tauri/target/release/crablink-desktop.exe`，前端资源已内嵌，无需外部 dev server。

## 自动更新与 GitHub Actions 发版

发版工作流位于 `.github/workflows/release.yml`，支持两种触发方式：

1. 推送版本标签：`git tag v0.2.0 && git push origin v0.2.0`
2. 在 GitHub Actions 页面手动运行 `Release` 工作流并填写版本号（不带 `v` 前缀）

发版前需在仓库 **Settings → Secrets and variables → Actions** 配置：

| Secret | 说明 |
| --- | --- |
| `TAURI_SIGNING_PRIVATE_KEY` | updater 签名私钥内容（务必离线备份，丢失后已安装用户将无法通过签名校验自动升级） |
| `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` | 私钥密码（生成时为空密码可留空） |

单次发布会产出：

- `CrabLink_<version>_x64-setup.exe`：NSIS 安装包（支持应用内自动更新）
- `latest.json` 及 `.sig`：updater 元数据
- `CrabLink_<version>_x64-portable.exe`：单文件免安装版
- `sha256sums.txt`：SHA-256 校验清单

> **更新源可见性提示**：updater 端点指向 `https://github.com/aoaostar/CrabLink/releases/latest/download/latest.json`。若仓库为私有状态，匿名客户端拉取 `latest.json` 会收到 404，应用内检查更新将无法发现新版本；需要启用自动更新时请确保仓库公开且已发布 Release。签名私钥切勿提交进仓库。

## License

MIT License · Copyright © aoaostar
