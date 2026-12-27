use crate::ssh;
use crate::store::Store;
use anyhow::{Result, bail};
use serde::Deserialize;
use serde_json::json;
use std::collections::HashMap;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::process::Command;

#[derive(Debug, Default, Deserialize)]
struct AlertConfig {
    #[serde(default)]
    urls: HashMap<String, String>,
    #[serde(default)]
    rules: AlertRules,
}

#[derive(Debug, Default, Deserialize)]
struct AlertRules {
    #[serde(default)]
    down: bool,
    #[serde(default)]
    disk: bool,
    #[serde(default)]
    mem: bool,
    #[serde(default)]
    #[serde(rename = "sshBan")]
    ssh_ban: bool,
}

pub async fn send_webhook(channel: &str, url: &str, title: &str, text: &str) -> Result<()> {
    let trimmed = url.trim();
    if trimmed.is_empty() {
        bail!("webhook URL is empty");
    }
    if !(trimmed.starts_with("https://") || trimmed.starts_with("http://")) {
        bail!("webhook URL must start with http:// or https://");
    }

    let payload = match channel {
        "feishu" => json!({
            "msg_type": "text",
            "content": { "text": format!("{title}\n{text}") }
        }),
        "wecom" | "dingtalk" => json!({
            "msgtype": "text",
            "text": { "content": format!("[KOMA] {title}\n{text}") }
        }),
        // Bark JSON POST endpoint (e.g. https://api.day.app/<key>)
        _ => json!({
            "title": title,
            "body": text,
            "group": "KOMA"
        }),
    };

    let body = serde_json::to_string(&payload)?;
    let out = Command::new("/usr/bin/curl")
        .arg("-sS")
        .arg("-f")
        .arg("-m")
        .arg("8")
        .arg("-H")
        .arg("Content-Type: application/json")
        .arg("-X")
        .arg("POST")
        .arg("-d")
        .arg(&body)
        .arg(trimmed)
        .output()
        .await?;

    if !out.status.success() {
        bail!(
            "webhook delivery failed: {}",
            String::from_utf8_lossy(&out.stderr).trim()
        );
    }
    Ok(())
}

pub fn spawn_alert_monitor(store: Arc<Store>) {
    tokio::spawn(async move {
        let mut fail_streak: HashMap<String, u32> = HashMap::new();
        let mut mem_high_streak: HashMap<String, u32> = HashMap::new();
        let mut last_fired: HashMap<String, Instant> = HashMap::new();
        let mut last_auth_snapshot: HashMap<String, String> = HashMap::new();
        let cooldown = Duration::from_secs(15 * 60);

        loop {
            tokio::time::sleep(Duration::from_secs(60)).await;

            let Some(raw) = store.get_ui_state("guard_alerts").ok().flatten() else {
                continue;
            };
            let Ok(cfg) = serde_json::from_str::<AlertConfig>(&raw) else {
                continue;
            };

            // P2-02: Trim stored webhook URLs before checking http/https scheme
            let active_targets: Vec<(String, String)> = cfg
                .urls
                .into_iter()
                .map(|(ch, u)| (ch, u.trim().to_string()))
                .filter(|(ch, u)| ch != "smtp" && (u.starts_with("https://") || u.starts_with("http://")))
                .collect();
            if active_targets.is_empty() {
                continue;
            }
            if !cfg.rules.down && !cfg.rules.disk && !cfg.rules.mem && !cfg.rules.ssh_ban {
                continue;
            }

            let nodes = store.list_nodes().unwrap_or_default();
            for node in nodes {
                let tel = ssh::collect_telemetry(&node).await;
                let mut alerts: Vec<(&str, String)> = Vec::new();

                if !tel.live {
                    let c = fail_streak.entry(node.id.clone()).or_insert(0);
                    *c += 1;
                    if cfg.rules.down && *c >= 3 {
                        alerts.push((
                            "down",
                            format!(
                                "Node {} ({}) failed 3 consecutive SSH healthchecks: {}",
                                node.id,
                                node.target_fingerprint(),
                                tel.error.unwrap_or_else(|| "unreachable".into())
                            ),
                        ));
                    }
                } else {
                    fail_streak.insert(node.id.clone(), 0);

                    if cfg.rules.disk && tel.disk_pct > 85 {
                        alerts.push((
                            "disk",
                            format!(
                                "Node {} root filesystem at {}% ({} / {})",
                                node.id, tel.disk_pct, tel.disk_used, tel.disk_total
                            ),
                        ));
                    }

                    if tel.mem_total_mb > 0 {
                        let mem_pct = (tel.mem_used_mb * 100) / tel.mem_total_mb;
                        if mem_pct > 90 {
                            let m = mem_high_streak.entry(node.id.clone()).or_insert(0);
                            *m += 1;
                            if cfg.rules.mem && *m >= 3 {
                                alerts.push((
                                    "mem",
                                    format!(
                                        "Node {} memory at {}% ({} / {} MB) for 3+ min",
                                        node.id, mem_pct, tel.mem_used_mb, tel.mem_total_mb
                                    ),
                                ));
                            }
                        } else {
                            mem_high_streak.insert(node.id.clone(), 0);
                        }
                    }

                    if cfg.rules.ssh_ban {
                        // P2-03: Strictly evaluate failed SSH logins within a real 5-minute window
                        // and deduplicate identical non-journald tail snapshots so hours-old failures never re-alert!
                        if let Ok((recent_fails, cursor)) =
                            ssh::count_recent_failed_ssh_logins(&node, 300).await
                        {
                            let is_new_window_activity = match &cursor {
                                Some(c) if c.contains('\n') => {
                                    let prev = last_auth_snapshot.get(&node.id);
                                    prev != Some(c)
                                }
                                Some(_) => true,
                                None => false,
                            };
                            if let Some(c) = cursor {
                                last_auth_snapshot.insert(node.id.clone(), c);
                            }
                            if recent_fails >= 5 && is_new_window_activity {
                                alerts.push((
                                    "ssh_ban",
                                    format!(
                                        "Node {} observed {} failed SSH login attempts within the last 5 minutes",
                                        node.id, recent_fails
                                    ),
                                ));
                            }
                        }
                    }
                }

                for (kind, msg) in alerts {
                    let key = format!("{}:{kind}", node.id);
                    let now = Instant::now();
                    if let Some(prev) = last_fired.get(&key) {
                        if now.duration_since(*prev) < cooldown {
                            continue;
                        }
                    }
                    let title = format!("KOMA ALERT // {} ({})", node.id.to_uppercase(), kind.to_uppercase());
                    let mut delivered_any = false;
                    for (ch, url) in &active_targets {
                        if send_webhook(ch, url, &title, &msg).await.is_ok() {
                            delivered_any = true;
                        }
                    }
                    // Only start cooldown after at least one channel delivery succeeds (P1-27)
                    if delivered_any {
                        last_fired.insert(key, now);
                    }
                }
            }
        }
    });
}
