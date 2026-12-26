# KOMA Architecture & AI Ops Gateway Design

## 1. Local-First, Agentless Runtime Architecture

```text
KOMA.app (WKWebView) / Browser (127.0.0.1:9000)
  │  Same-Origin Session Cookie + X-Koma-Csrf + Binary WS
  ▼
KOMA Core (Single Rust Binary)
  ├── OpenSSH Executor & Tunnel Manager ──▶ Remote VPS Hosts (SSH :22)
  │     ├── Differential Telemetry (/proc/stat, /proc/meminfo, /proc/net/dev, df, ss)
  │     ├── Podman / Docker Containers, Credentials/Account Admin & /srv/compose Stacks
  │     ├── Zero-Downtime Blue-Green Release + Instant Standby Wake-up Rollback
  │     ├── Caddy (Auto-HTTPS) / Nginx Validation & Reload + Sing-box Reality Provisioner
  │     ├── NUL-Safe Atomic SFTP Read/Upload & Interactive PTY Shell
  │     └── On-Demand Conflict-Free Local Port Forwarding (127.0.0.1:<ephemeral> -> 127.0.0.1:<service>)
  ├── Bounded SQLite Store (~/.koma/koma.db, 0600, 500-row ring buffer on audit/approvals)
  ├── 60s Background Health & SSH Auth Monitor ──▶ Bark / Feishu / WeCom / DingTalk Webhooks
  └── Native MCP Server (HTTP POST /mcp + `koma mcp` Stdio)
        ▲
        │ Zero SSH-Key Exposure + Target-Bound Human-in-the-Loop Guardrails
        AI Coding Agents (Claude Code / Cursor / Codex / Antigravity)
```

## 2. Dedicated AI Ops Channel (MCP + Target-Bound Approval Guard)

Instead of handing an LLM raw `~/.ssh` private keys or unrestricted shell access, KOMA acts as a **local, policy-enforced SSH Ops Gateway**:

### Tiered Tool Policy
- **L0 · Read-Only (Auto-Approved when policy is `read_only` or `approve_writes`)**
  - `koma_list_nodes`
  - `koma_node_metrics`
  - `koma_list_containers`
  - `koma_container_logs`
  - `koma_auth_logs`
- **L1 · Mutating (Requires Human Approval in `approve_writes` mode)**
  - `koma_container_action` (`start` / `stop` / `restart`)
  - `koma_firewall_ban`
  - `koma_exec_command`

### Target-Identity Integrity Flow for L1 Actions
1. An AI agent calls an L1 MCP tool against `node_id`.
2. KOMA snapshots the exact SSH target fingerprint (`user@host:port`) at submission time and stores a `PENDING` approval record in SQLite, lighting up the top-bar `AI · N` indicator.
3. The operator reviews the multi-line verbatim command and target fingerprint in **`AI → Approvals`** and clicks **Approve** or **Reject**.
4. Before executing, KOMA verifies that `node_id` still resolves to the exact same `user@host:port` fingerprint (preventing TOCTOU host-retargeting execution).
5. The execution exit status, duration, and output are committed atomically alongside the approval resolution into the **Audit Ledger** (capped via a 500-entry ring buffer).
