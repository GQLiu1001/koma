# KOMA Architecture & AI Ops Channel Design

## 1. Runtime Architecture (Local-First, Agentless)

```text
Browser (127.0.0.1:9000) ──HTTP/WS──▶ KOMA (Single Rust Binary, ~15MB RAM)
                                        ├── russh / russh-sftp ──▶ VPS Nodes (SSH :22)
                                        │     ├── Telemetry (/proc, df, ss)
                                        │     ├── Podman / Docker CLI & Compose
                                        │     ├── Caddy / Nginx + ACME Certs
                                        │     ├── UFW / Fail2Ban / Cron / Backup
                                        │     └── On-demand SSH Local Port Forward (Web UI)
                                        ├── SQLite (nodes, envs, encrypted vars, audit ledger)
                                        └── MCP Server (/mcp & `koma mcp` stdio)
                                              ▲
                                              │ Typed Tools + Approval Guard
                                  AI Agents (Claude Code / Cursor / Codex / Antigravity)
```

## 2. Dedicated AI Ops Channel (MCP + Human-in-the-Loop)

Instead of giving an LLM raw SSH keys or unrestricted shell execution, KOMA acts as a **structured, policy-enforced Ops Gateway**:

### Tiered Tool Policy
- **L0 · Read-Only (Auto-Approved)**
  - `koma_list_nodes`, `koma_node_metrics`, `koma_list_containers`, `koma_container_logs`
  - `koma_proxy_routes`, `koma_cert_status`, `koma_firewall_status`, `koma_release_status`
- **L1 · Mutating / Risky (Requires Approval)**
  - `koma_container_action` (`restart` / `stop` / `start`)
  - `koma_proxy_apply`, `koma_firewall_rule`, `koma_fail2ban_unban`
  - `koma_release_deploy`, `koma_release_rollback`, `koma_exec_command`

### Safety Flow for L1 Actions
1. Agent invokes an L1 MCP tool (e.g. `koma_container_action(node="hk-01", name="taoxuan-api", action="restart")`).
2. KOMA validates parameters, generates the exact SSH command + pre-flight diff, creates a `PENDING` approval record in SQLite, and pushes a notification (KOMA top bar badge + optional Bark/Feishu/WeCom).
3. Human reviews and clicks **APPROVE** or **REJECT** in KOMA UI (or replies via webhook callback).
4. Before mutating config files (`Caddyfile`, `compose.yml`, UFW rules), KOMA captures an automatic rollback snapshot.
5. Execution result, stdout/stderr, duration, and snapshot ID are recorded in the **Audit Ledger** for 1-click rollback.

### Optional Built-in BYOK Diagnosis
- Inside the KOMA log viewer (`LOGS`), an optional `AI DIAGNOSE` action packs the last N error lines + node memory/CPU context + container inspect output and streams root-cause analysis from any OpenAI-compatible endpoint (DeepSeek / Claude / OpenAI / local Ollama).
