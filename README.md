<p align="center">
  <img src="docs/logo.png" alt="KOMA Logo" width="96" height="96" />
</p>

<h1 align="center">KOMA</h1>

<p align="center">
  <b>静止时极简，运行时有生命力，异常时一眼可见，操作时所见即所得。</b><br/>
  <sub>源自古希腊语 <b>Κῶμα (Kōma)</b> 与银币浮雕钢印 <b>Κόμμα (Kómma)</b> —— 静谧守夜，瞬时唤醒。</sub><br/><br/>
  面向个人开发者与独立团队的无 Agent、本地优先多机 SSH 运维与蓝绿发布桌面控制台<br/>
  （Rust + Swift <code>WKWebView</code> + React 19 + 原生 MCP AI 运维网关）
</p>

---

## 核心特性

- **原生超轻桌面端 + 单二进制内核**：`KOMA.app` 整包仅约 **5.1 MB**（内置 Rust 守护进程、SQLite、`xterm.js` PTY 与 macOS 原生 `WKWebView` 壳），零 Electron 依赖；本地存储自带环形缓冲区上限与日志轮转（常驻磁盘占用 `< 1 MB`）。
- **100% 无远端 Agent 侵入**：纯本机 OpenSSH 直连与 `ControlMaster` 连接复用，支持智能去重导入 `~/.ssh/config`（含 `Include` 与 `ssh -G` 解析，自动识别已注册主机与本机虚拟机）；服务器上无需安装任何常驻后台或暴露额外管理面板端口（安全组仅需放行 `22 / 80 / 443`）。
- **CI/CD 版本下拉选择 + 可视化蓝绿发布 + 秒级回滚**：自动拉取镜像仓库真实 Tag 列表并与 GitHub Actions 构建记录（构建号、提交说明、实时 `Building on CI…` 状态）合并展示，默认选中最新构建，支持跨多版本回溯上线；内置实时 SVG 流量拓扑、Caddy 自动 HTTPS 证书签发与反代校验保护（重载失败自动回滚配置、绝不误停在服旧容器），以及免重拉镜像秒级唤醒备用槽容器的一键 `Rollback`。
- **容器账密与内网 Web UI 隧道直连**：所有中间件容器默认仅绑定服务器回环 `127.0.0.1`，在 `Podman / Docker` 容器行点击 `Access` 即可实时读取/修改数据库与缓存账密、管理服务账号、复制 Navicat / Redis Insight SSH 隧道参数，或点击端口号（如 `:15672 ↗`、`:9001 ↗`）按需拉起无冲突 SSH 本地隧道打开 Web 控制台。
- **严格目标绑定与主动安全防御**：本地管理 API 全量启用同源校验 + `HttpOnly` 会话 Cookie + CSRF 双重鉴权；内置 **`Guard → Fail2Ban`** 实时封禁名单、一键拉黑/解封与 `/var/log/fail2ban.log` 审计流；SFTP 原子替换写入、PTY 会话与 MCP L1 审批全链路绑定目标主机指纹（`user@host:port`），彻底杜绝跨机误写。
- **原生 MCP AI 运维网关**：同时提供 HTTP (`POST /mcp` + Bearer Token) 与 Stdio (`koma mcp`) 双协议入口，让 Claude Code、Cursor、Codex、Antigravity 在**零接触 SSH 私钥**的前提下安全执行 L0 只读诊断与 L1 人工写前审批。

---

## 界面预览

### 1. Node · 60 采样交互式实时遥测、异常高亮与时间轴进程联动（Polar 浅色主题）
![Node Polar](docs/screenshots/01-node-polar.png)

### 2. Podman / Docker · 极简容器工作台、在线账密账号管理（`Access`）与一键 SSH 隧道跳转
![Podman Containers & Access](docs/screenshots/02-podman-webui.png)

### 3. Release · CI/CD 版本下拉选择器、实时蓝绿流量拓扑与一键秒级 `Rollback`（Obsidian 深色主题）
![Release Blue-Green Topology](docs/screenshots/03-release-obsidian.png)

### 4. AI Ops Channel · 原生 MCP 网关与目标主机绑定的 L1 写前人工审批护栏
![AI MCP Gateway](docs/screenshots/04-ai-mcp.png)

---

## 功能模块一览

| 模块 | 核心能力 |
|---|---|
| **Node** | 基于 `/proc/stat` 采样差值的真实 CPU 曲线、Memory / Network / Disk 同屏指标切换、峰值自动标橙、历史采样点时间轴回溯与 Top 进程联动、监听端口作用域识别（`Public / Interface / Local`）及核心守护进程快捷控制 |
| **Services** | `systemd` 服务健康聚合、实时过滤、行内平滑展开 `systemctl status` 与 `journalctl` 日志检索、准确区分 `Reload` 与 `Restart` |
| **Podman / Docker** | 双容器引擎独立视图与一键安装（自动配置国内镜像加速源、`koma-net` 共享桥接网络及 `podman-restart` 开机自启）；支持容器行内日志、**`Access` 在线账密查看/改密/建号**（MySQL / PostgreSQL / Redis / RabbitMQ / MinIO）、**`Env` 环境变量与挂载检查**、Web UI 端口一键 SSH 隧道直连与 `/srv/compose` Compose 栈部署 |
| **Release** | 项目 × 多环境（`prod / pre`）× 独立环境变量管理；**镜像仓库 Tag + GitHub Actions 构建列表下拉框**（默认选中最新构建、支持跨多版本回溯）；启动备用槽位 → HTTP 探活 → 自动写入并校验 Caddy（自动 HTTPS）或 Nginx 反代切流 → 优雅停机旧槽位；支持**免重拉秒级唤醒旧槽容器 `Rollback`** 与一键复制排障日志 |
| **Deploy** | 多技术栈快捷单容器发射器，内置启动后 `inspect` 存活探针与崩溃日志自动捕获 |
| **Proxy** | **Caddy / Nginx** 实时解析服务器生效反代路由（自动同步 `Release` 蓝绿路由）+ 可视化新增路由校验热重载 + Let's Encrypt / ACME 证书扫描；内置海外 VPS 一键开通 **Sing-box (`VLESS + xtls-rprx-vision + Reality + TCP BBR`)** 并自动生成 `vless://` 链接与 Clash Meta 配置 |
| **SFTP** | 基于 NUL 分隔符的无损目录解析（支持连续空格文件名与软链目标识别）、文本在线原子编辑（大文件与二进制保护）、行内重命名、拖拽上传与下载 |
| **Store** | 一键安装运行时（Podman / Docker）、反代（Caddy / Nginx）、安全组件（Fail2Ban）及持久化中间件（MySQL 8.0 / PostgreSQL 17 / Redis 7 / RabbitMQ 4.0 / MinIO，数据默认持久化至 `/srv/data/*` 并仅绑定 `127.0.0.1`），安装完成实时自动刷新状态 |
| **Shell** | 基于 `portable-pty` + WebSocket 二进制帧 + `@xterm/xterm` 的原生交互式 SSH 终端（完整支持 `vim`、`htop`、中文与 Emoji），目标地址变更自动重连防误敲 |
| **Guard** | **Fail2Ban 实时封禁 IP 名单、一键拉黑/解封与 `/var/log/fail2ban.log` 事件审计流**；`SSH Auth` 登录成功/爆破明细；UFW 防火墙；60s 后台健康/磁盘/内存监控与多通道 Webhook 实测推送（Bark / 企微 / 飞书 / 钉钉）；Crontab；`/srv/backups` 归档及 `.koma` 节点迁移包导入导出 |
| **AI Ops (MCP)** | **L0 只读自动放行**（`koma_list_nodes`、`koma_node_metrics`、`koma_list_containers`、`koma_container_logs`、`koma_auth_logs`）；**L1 变更强制审批**（`koma_container_action`、`koma_firewall_ban`、`koma_exec_command`），单事务落盘审计台账 |

---

## 快速开始

### 1. 构建并安装 macOS 原生桌面应用

需要环境：macOS 13.0+、Rust (`cargo`)、Node.js 20+、Xcode Command Line Tools (`swiftc`)。

```bash
# 一键编译前端、Rust 内核与 Swift 原生壳，并原子安装到 /Applications/KOMA.app
./scripts/bundle.sh --install

# 启动桌面端
open /Applications/KOMA.app
```

> 若在其他 Mac 上直接拷贝运行未签发 Apple Developer ID 公证的社区构建包，首次打开前可执行一次：
> ```bash
> xattr -cr /Applications/KOMA.app
> ```

### 2. CLI 与无头 Web 模式

```bash
# 分步编译二进制与运行后端单元测试
(cd web && npm ci && npm run build)
cargo test
cargo build --release

# 启动本地 Web 控制台 + HTTP MCP 网关（默认监听 http://127.0.0.1:9000）
./target/release/koma serve --port 9000

# 查看已注册节点及本机 ~/.ssh/config 自动发现的服务器
./target/release/koma nodes
```

### 3. 接入 AI 编码助手（Claude Code / Cursor / Antigravity）

打开 KOMA 右上角 **`AI`** 面板可一键复制配置，或直接接入 Stdio 模式（AI 助手全程不接触你的 `~/.ssh` 私钥）：

```json
{
  "mcpServers": {
    "koma": {
      "command": "/Applications/KOMA.app/Contents/MacOS/koma-bin",
      "args": ["mcp"]
    }
  }
}
```

---

## 推荐生产运维工作流（CI/CD + KOMA 蓝绿发布）

1. **云端构建**：代码 `git push` 后由 GitHub Actions 构建前后端一体化容器镜像（同时打上 7 位提交 SHA 标签与 `latest`）并推送至镜像仓库（GHCR / 阿里云 ACR / Docker Hub）。
2. **基础设施隔离**：通过 KOMA `Store` 在服务器一键部署 `Podman`、`Caddy`、`Fail2Ban` 以及绑定在 `127.0.0.1` 的 `MySQL / Redis / RabbitMQ / MinIO`（云服务器安全组仅开放 `22 / 80 / 443`）。
3. **版本选择、零停机上线与回滚**：在 KOMA `Release` 下拉框自动选中最新构建版本（或任选历史构建回溯），点击 **`Release to Blue / Green`** 自动完成拉取、45s 健康探活、Caddy 自动签发 HTTPS 证书并无感切流；出现异常可点击 **`Rollback`** 秒级唤醒上一槽位容器切回流量。

---

## 项目结构

```text
koma/
├── Cargo.toml
├── build.rs                      # 允许全新克隆仓库在未构建前端时直接通过 cargo check / cargo test
├── Assets/
│   └── AppIcon.icns              # KOMA 古希腊静谧守夜神 (Κῶμα) macOS 原生应用图标
├── macos/
│   └── KomaDesktop.swift         # 原生 AppKit + WKWebView 桌面壳（端口自动避让、守护进程托管、1 MiB 日志轮转）
├── src/
│   ├── main.rs                   # CLI 入口（serve / mcp / nodes）
│   ├── api.rs                    # Axum 路由、同源 Cookie + CSRF 鉴权、流式命令输出、PTY WebSocket、SFTP 接口
│   ├── mcp.rs                    # MCP 2025-03-26 JSON-RPC 引擎与目标指纹绑定的 L0/L1 审批护栏
│   ├── monitor.rs                # 60s 后台健康/资源/SSH 认证监控与多通道 Webhook 推送器
│   ├── ssh.rs                    # OpenSSH 执行器、差分遥测采样、原子 SFTP 读写与独立端口转发隧道管理
│   ├── store.rs                  # ~/.koma/koma.db (0600) SQLite 存储、500 条环形审计上限与原子字段更新
│   └── models.rs                 # 前后端共享模型定义
├── web/                          # React 19 + TypeScript + Vite 6 + Tailwind CSS v4 + xterm.js 前端
│   └── src/
│       ├── api/                  # API 客户端与跨页面持久化的流式后台任务存储 (tasks.ts)
│       ├── components/           # Header、Sidebar、CommandPalette (⌘K)、PortalDropdown、TermSkeleton 等
│       ├── modals/               # AddNode、AiOps、Guard (含 Fail2Ban)、Certs、ContainerAccess (账密与账号管理)
│       └── pages/                # Node、Services、Runtime (Podman/Docker)、Release、Deploy、Proxy、SFTP、Store、Shell
├── docs/
│   ├── logo.png                  # README 顶部品牌标志
│   ├── architecture.md           # 本地优先无 Agent 架构与 MCP L0/L1 安全模型说明
│   └── screenshots/              # 最新版界面预览截图
└── scripts/
    └── bundle.sh                 # macOS 13.0+ 原生 .app 打包、签名校验与原子安装脚本
```

## License

MIT
