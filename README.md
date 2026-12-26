# KOMA

极简、无 Agent、单二进制的本地多机 SSH 运维与发布控制台（Rust + Tailwind + 原生 MCP AI 运维通道）。

- **纯 Rust 静态单二进制**：Release 包体积 **2.7 MB**（内置 SQLite + 内嵌前端），实测常驻内存仅 **~6.1 MB**
- **零远端 Agent 侵入**：基于 OpenSSH ControlMaster 连接复用，直接读取本机 `~/.ssh/config` 与私钥管理多台 Linux 节点，并支持按需本地端口转发一键拉起中间件 Web UI
- **极简北欧工业黑白 + 暗橙视觉**：Polar / Obsidian 瞬切，零冗余文案，专注高频真实运维动线
- **原生 AI 运维通道（MCP + 写前审批 + 审计台账）**：同时支持 HTTP (`POST /mcp` + Bearer Token) 与 Stdio (`koma mcp`)，Claude Code / Cursor / Antigravity 零私钥直连

## 界面预览

### NODE · 实时遥测、进程、端口与服务总览（Polar）
![NODE Polar](docs/screenshots/01-node-polar.png)

### PODMAN · WEB UI 聚合一键跳转 & Compose 文件夹管理
![PODMAN Web UI](docs/screenshots/02-podman-webui.png)

### RELEASE · 蓝绿零停机发布中心（Obsidian）
![RELEASE Obsidian](docs/screenshots/03-release-obsidian.png)

### AI // OPS CHANNEL · 原生 MCP 网关与 L0/L1 写前审批护栏
![AI MCP Gateway](docs/screenshots/04-ai-mcp.png)

## 功能模块

1. **NODE**：实时遥测、Top 进程、监听端口（直达防火墙）、守护进程与快捷服务表
2. **SERVICES**：`APPS` 与 `INFRA`（MySQL / Redis / RabbitMQ / MinIO / PostgreSQL / Nacos）分离管理，内置账号/ACL/Bucket/插件配置与 Web UI 一键跳转
3. **PODMAN / DOCKER**：按节点探测安装状态；Compose 文件夹折叠、`WEB UI` 等宽聚合高亮跳转、镜像/网络/卷、`+ RUN` / `+ COMPOSE`
4. **RELEASE**：对接 GitHub Actions 制品的蓝绿发布（多项目 × 动态多环境 × 独立 `.env` × 4 步零停机切流 × 一键回滚）
5. **DEPLOY / SFTP / PROXY / STORE / SHELL**：通用部署、SFTP 在线编辑、Caddy/Nginx 双引擎反代 + SSL 证书中心（含 DNS-01 泛域名）、应用商店、Web SSH 终端
6. **GUARD**：告警推送（Bark / 企微 / 飞书 / 钉钉 / SMTP）、UFW 防火墙 & SSH 安全加固 & Fail2Ban、`SSH AUTH` 登录/爆破 IP 日志一键封禁、Cron 定时任务、异地备份（R2 / S3 / OSS / COS）与 `.koma` 加密迁移包
7. **AI OPS（原生 MCP 网关）**：
   - **L0 只读工具（自动放行）**：`koma_list_nodes`、`koma_node_metrics`、`koma_list_containers`、`koma_container_logs`、`koma_auth_logs`
   - **L1 写操作（写前拦截审批）**：`koma_container_action`、`koma_firewall_ban`、`koma_exec_command`（全部生成快照编号并进入 `AI -> APPROVALS` 人工审批队列，完整落入 SQLite `AUDIT` 台账）

## 构建与运行

```bash
# 运行单元测试
cargo test

# 编译发布版单二进制（约 2.7 MB）
cargo build --release

# 启动本地 Web 控制台 + HTTP MCP 网关（默认 http://127.0.0.1:9000）
./target/release/koma serve --port 9000

# 打包为 macOS KOMA.app 并安装到 /Applications
./scripts/bundle.sh --install

# 查看已注册节点及本机 ~/.ssh/config 发现的主机
./target/release/koma nodes

# 以 Stdio MCP Server 模式运行（供 Claude Code / Cursor / Antigravity 调用）
./target/release/koma mcp
```

## 项目结构

```text
koma/
├── Cargo.toml
├── src/
│   ├── main.rs      # CLI 入口（serve / mcp / nodes）
│   ├── api.rs       # Axum HTTP 路由 + 内嵌前端 + Bearer 鉴权 /mcp
│   ├── mcp.rs       # MCP 2025-03-26 JSON-RPC 引擎与 L0/L1 审批护栏
│   ├── ssh.rs       # OpenSSH ControlMaster 执行器、~/.ssh/config 解析与隧道管理
│   ├── store.rs     # 本地 ~/.koma/koma.db SQLite 持久化层
│   └── models.rs    # 核心数据结构
├── web/             # Vite + React 19 + TypeScript + Tailwind v4 模块化前端
│   └── src/
│       ├── api/        # 强类型 Rust REST API 客户端
│       ├── components/ # Header / Sidebar / Modal / PortalDropdown / Sparkline / LogViewer
│       ├── modals/     # AddNode / Guard (5 tabs) / AiOps (MCP) / Certs
│       └── pages/      # Node / Services / Runtime / Release / Deploy / Sftp / Proxy / Store / Shell
├── scripts/         # macOS .app 打包与安装脚本（自动编译前端 + Rust 单二进制）
└── docs/            # 架构文档与 README 展示截图
```
