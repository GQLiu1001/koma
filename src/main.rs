mod api;
mod mcp;
mod models;
mod monitor;
mod ops;
mod ssh;
mod store;

use crate::api::{AppState, build_router};
use crate::ssh::TunnelManager;
use crate::store::Store;
use anyhow::Result;
use clap::{Parser, Subcommand};
use std::net::SocketAddr;
use std::sync::Arc;
use tracing_subscriber::EnvFilter;

#[derive(Parser)]
#[command(
    name = "koma",
    version,
    about = "Minimalist local-first SSH multi-VPS ops & release control panel + MCP AI Ops gateway"
)]
struct Cli {
    #[command(subcommand)]
    command: Option<Commands>,
}

#[derive(Subcommand)]
enum Commands {
    /// Start the local web console + HTTP MCP gateway (default)
    Serve {
        #[arg(long, default_value = "127.0.0.1")]
        host: String,
        #[arg(short, long, default_value_t = 9000)]
        port: u16,
    },
    /// Run native MCP server over stdio (for Claude Code / Cursor / Antigravity)
    Mcp,
    /// List registered SSH nodes and discovered ~/.ssh/config hosts
    Nodes,
}

#[tokio::main]
async fn main() -> Result<()> {
    let cli = Cli::parse();
    let store = Arc::new(Store::open_default()?);

    match cli.command.unwrap_or(Commands::Serve {
        host: "127.0.0.1".into(),
        port: 9000,
    }) {
        Commands::Serve { host, port } => {
            tracing_subscriber::fmt()
                .with_env_filter(
                    EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info")),
                )
                .init();

            let addr: SocketAddr = format!("{host}:{port}").parse()?;
            // Bind TCP port and acquire primary serve lock BEFORE running crash recovery (P1-30)
            let listener = tokio::net::TcpListener::bind(addr).await?;
            let _serve_lock = acquire_primary_serve_lock();
            if _serve_lock.is_some() {
                let recovered = store.recover_interrupted_approvals()?;
                if recovered > 0 {
                    tracing::warn!("Recovered {recovered} interrupted AI approval(s) from previous session");
                }
            }

            let ai = store.get_ai_config()?;
            // P1-20: Only run background alert monitor in the primary daemon holding `~/.koma/serve.lock`
            if _serve_lock.is_some() {
                monitor::spawn_alert_monitor(store.clone());
            }

            let tunnels = Arc::new(TunnelManager::new());
            let state = Arc::new(AppState::new(store, tunnels.clone()));
            let app = build_router(state);

            tracing::info!("KOMA v{} listening on http://{}", env!("CARGO_PKG_VERSION"), addr);
            tracing::info!("MCP HTTP gateway: http://{}/mcp (policy: {})", addr, ai.policy);

            let (shutdown_tx, shutdown_rx) = tokio::sync::oneshot::channel::<()>();
            tokio::spawn(async move {
                shutdown_signal().await;
                let _ = shutdown_tx.send(());
            });

            // Cap graceful drain to 1.8s so long-running streaming requests never hang desktop app quit (P1-29)
            let server = axum::serve(listener, app);
            tokio::select! {
                res = server => {
                    res?;
                }
                _ = shutdown_rx => {
                    tracing::info!("Shutdown signal received — closing SSH tunnels");
                }
            }
            tunnels.close_all();
        }
        Commands::Mcp => {
            mcp::run_stdio_server(store).await?;
        }
        Commands::Nodes => {
            let saved = store.list_nodes()?;
            println!("REGISTERED NODES ({}):", saved.len());
            for n in &saved {
                println!(
                    "  - {:<14} {}@{}:{}  ({})",
                    n.id, n.user, n.host, n.port, n.key_path
                );
            }
            let discovered = ssh::discover_ssh_config();
            println!("\nDISCOVERED ~/.ssh/config ({}):", discovered.len());
            for h in &discovered {
                println!(
                    "  - {:<14} {}@{}:{}  ({})",
                    h.alias, h.user, h.host, h.port, h.identity_file
                );
            }
        }
    }

    Ok(())
}

async fn shutdown_signal() {
    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };

    #[cfg(unix)]
    let terminate = async {
        if let Ok(mut sig) = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()) {
            sig.recv().await;
        } else {
            std::future::pending::<()>().await;
        }
    };

    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();

    tokio::select! {
        _ = ctrl_c => {},
        _ = terminate => {},
    }
}

fn acquire_primary_serve_lock() -> Option<std::fs::File> {
    let lock_path = dirs::home_dir()?.join(".koma").join("serve.lock");
    let file = std::fs::OpenOptions::new()
        .create(true)
        .write(true)
        .truncate(false)
        .open(lock_path)
        .ok()?;
    #[cfg(unix)]
    {
        use std::os::fd::AsRawFd;
        unsafe extern "C" {
            fn flock(fd: i32, operation: i32) -> i32;
        }
        // LOCK_EX (2) | LOCK_NB (4) = 6
        let rc = unsafe { flock(file.as_raw_fd(), 6) };
        if rc != 0 {
            return None;
        }
    }
    Some(file)
}
