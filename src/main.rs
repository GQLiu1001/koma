mod api;
mod mcp;
mod models;
mod monitor;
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

            let recovered = store.recover_interrupted_approvals()?;
            if recovered > 0 {
                tracing::warn!("Recovered {recovered} interrupted AI approval(s) from previous session");
            }
            let ai = store.get_ai_config()?;
            monitor::spawn_alert_monitor(store.clone());

            let tunnels = Arc::new(TunnelManager::new());
            let state = Arc::new(AppState::new(store, tunnels.clone()));
            let app = build_router(state);
            let addr: SocketAddr = format!("{host}:{port}").parse()?;

            tracing::info!("KOMA v{} listening on http://{}", env!("CARGO_PKG_VERSION"), addr);
            tracing::info!("MCP HTTP gateway: http://{}/mcp (policy: {})", addr, ai.policy);

            let listener = tokio::net::TcpListener::bind(addr).await?;
            axum::serve(listener, app)
                .with_graceful_shutdown(shutdown_signal())
                .await?;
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
