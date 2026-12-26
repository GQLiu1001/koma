# KOMA

极简、无 Agent、本地优先的多机 SSH 运维与发布桌面控制台（Rust + Swift `WKWebView` + React + 原生 MCP AI 运维通道）。

- **原生轻量桌面应用 + 单二进制内核**：`KOMA.app` 整包约 **3.6 MB**（内置 Rust 守护进程、SQLite、`xterm.js` PTY 与原生 `WKWebView` 壳），零 Electron 依赖
- **零远端 Agent 侵入**：基于 OpenSSH `ControlMaster` 连接复用，支持导入 `~/.ssh/config`（含 `Include` 与 `ssh -G` 解析），并支持按需分配无冲突本地端口拉起容器 Web UI 隧道
- **严格操作安全与目标绑定**：本地管理 API 全量启用同源校验 + `HttpOnly` 会话 Cookie + CSRF 双重鉴权；节点编辑、SFTP 原子读写、PTY 终端与 MCP L1 审批均绑定目标主机指纹（`user@host:port`），杜绝跨主机误写与大文件截断
- **原生 AI 运维通道（MCP + 目标绑定写前审批 + 事务审计台账）**：同时支持 HTTP (`POST /mcp` + Bearer Token) 与 Stdio (`koma-bin mcp`)，Claude Code / Cursor / Antigravity 零私钥接入

## 界面预览

### NODE · 实时差分 CPU 遥测、进程、端口作用域与守护进程（Polar）
![NODE Polar](docs/screenshots/01-node-polar.png)

### PODMAN · WEB UI 隧道跳转 & Compose 栈管理
![PODMAN Web UI](docs/screenshots/02-podman-webui.png)

### RELEASE · 蓝绿容器发布中心（Obsidian）
![RELEASE Obsidian](docs/screenshots/03-release-obsidian.png)

### AI // OPS CHANNEL · 原生 MCP 网关与 L0/L1 写前审批护栏
![AI MCP Gateway](docs/screenshots/04-ai-mcp.png)

## 功能模块

1. **NODE**：基于 `/proc/stat` 采样差值的真实实时 CPU 曲线、内存、网络吞吐、磁盘/Inode、Top 进程、监听端口（区分 `PUBLIC / IFACE / LOCAL`）与守护进程重载/重启
2. **SERVICES**：`INFRA` 与 `SYSTEM / APPS` systemd 单元分组、实时搜索过滤、启停与 `journalctl` 日志检索
3. **PODMAN / DOCKER**：按节点探测安装状态（区分未安装与 SSH 异常）及一键安装；支持容器管理、`/srv/compose` Compose 栈部署（`+ COMPOSE`）、`WEB UI` 无冲突 SSH 隧道直连、镜像/网络/卷与 `+ RUN`
4. **RELEASE**：真实 SSH 蓝绿容器发布（项目 × 多环境 × 独立 `.env` 变量管理 × 备用槽位启动 × 远端端口/HTTP 健康检查 × 反代上游切换与旧槽位停机）
5. **DEPLOY / SFTP / PROXY / STORE / SHELL**：
   - **DEPLOY**：多栈容器部署 + 启动后 `inspect` 存活校验（自动识别启动即崩溃的容器并拉取错误日志）
   - **SFTP**：基于 NUL 分隔的无损目录解析（支持多空格文件名与软链展示）、1 MiB 文本与二进制保护防截断、临时文件原子替换写入、拖拽上传与下载
   - **PROXY & CERTS**：Caddy / Nginx 双引擎配置暂存、校验（`caddy validate` / `nginx -t`）、失败自动回滚与热重载；证书到期时间与续期定时器实机扫描
   - **STORE**：自动适配节点已安装的 Podman / Docker，数据库与中间件安装前自动生成随机强口令
   - **SHELL**：基于 `portable-pty` + WebSocket 二进制帧与 `@xterm/xterm` 的真实交互式 SSH PTY 终端（支持 `vim` / `htop` / 多字节中文与 Emoji 无乱码）
6. **GUARD**：后台 60s 周期监控与 Webhook 告警推送（Bark / 企微 / 飞书 / 钉钉 + `TEST` 实测推送）、UFW 防火墙、`SSH AUTH` 登录/爆破日志封禁、Crontab 管理、`/srv/backups` 快照归档（可选 `rclone` 同步）与 `.koma` 节点/配置迁移包导入导出
7. **AI OPS（原生 MCP 网关）**：
   - **L0 只读工具（自动放行）**：`koma_list_nodes`、`koma_node_metrics`、`koma_list_containers`、`koma_container_logs`、`koma_auth_logs`
   - **L1 写操作（目标绑定 + 人工审批）**：`koma_container_action`、`koma_firewall_ban`、`koma_exec_command`（记录提交时目标主机指纹，审批时校验主机未漂移，状态与审计在单事务内落盘）

## 从源码构建与安装

```bash
# 1. 构建前端产物并编译打包安装 macOS 原生应用到 /Applications/KOMA.app
./scripts/bundle.sh --install

# 或分步手动构建 CLI：
(cd web && npm ci && npm run build)
cargo test
cargo build --release

# 启动本地 Web 控制台 + HTTP MCP 网关（默认 http://127.0.0.1:9000）
./target/release/koma serve --port 9000

# 查看已注册节点及本机 ~/.ssh/config 发现的主机
./target/release/koma nodes

# 以 Stdio MCP Server 模式运行
/Applications/KOMA.app/Contents/MacOS/koma-bin mcp
```

## 项目结构

```text
koma/
├── Cargo.toml
├── build.rs         # 确保全新克隆仓库在前端未构建前也可通过 cargo check/test
├── macos/
│   └── KomaDesktop.swift # 原生 AppKit + WKWebView 桌面壳（异步健康校验、端口避让、守护进程托管）
├── src/
│   ├── main.rs      # CLI 入口（serve / mcp / nodes）
│   ├── api.rs       # Axum 路由、同源会话 + CSRF 鉴权、二进制 PTY WebSocket、SFTP 接口
│   ├── mcp.rs       # MCP 2025-03-26 JSON-RPC 引擎与目标绑定 L0/L1 审批护栏
│   ├── monitor.rs   # 60s 后台健康/资源/SSH 爆破告警循环与 Webhook 推送器
│   ├── ssh.rs       # OpenSSH 执行器、差分 CPU 采集、原子 SFTP 读写与无冲突隧道管理
│   ├── store.rs     # ~/.koma/koma.db (0600) SQLite 存储、崩溃恢复与原子字段合并
│   └── models.rs    # 前后端共享数据结构
├── web/             # Vite + React 19 + TypeScript + Tailwind v4 + xterm.js 前端
└── scripts/
    └── bundle.sh    # macOS 13.0 部署目标编译、严格签名校验与原子替换安装脚本
```
