use notify::{Config, Event, RecommendedWatcher, RecursiveMode, Watcher};
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::PathBuf;
use std::sync::mpsc;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AgentHookStatus {
    pub agent: String,
    pub tool: String,
    pub state: String,
    #[serde(default)]
    pub event: String,
    #[serde(default)]
    pub detail: String,
    #[serde(default)]
    pub pid: u32,
    #[serde(default)]
    pub pid_start: String,
    #[serde(default)]
    pub cwd: String,
    #[serde(default)]
    pub session_id: String,
    #[serde(default)]
    pub updated_at: f64,
    #[serde(default)]
    pub state_since: f64,
}

pub fn status_dir() -> PathBuf {
    #[cfg(target_os = "linux")]
    {
        if let Ok(xdg) = std::env::var("XDG_RUNTIME_DIR") {
            let trimmed = xdg.trim();
            if !trimmed.is_empty() {
                return PathBuf::from(trimmed).join("ronin-agent-status");
            }
        }
    }
    std::env::temp_dir().join("ronin-agent-status")
}

pub fn ledger_hook_toggle_path() -> PathBuf {
    let base = dirs::config_dir().unwrap_or_else(|| PathBuf::from("."));
    base.join("ronin").join("ledger-status-hook")
}

pub fn get_ledger_hook_enabled() -> bool {
    match fs::read_to_string(ledger_hook_toggle_path()) {
        Ok(raw) => !matches!(
            raw.trim().to_ascii_lowercase().as_str(),
            "0" | "false" | "off" | "no" | "disabled"
        ),
        Err(_) => true,
    }
}

pub fn set_ledger_hook_enabled(enabled: bool) -> Result<bool, String> {
    let path = ledger_hook_toggle_path();
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("Failed to create config dir: {e}"))?;
    }
    let tmp = path.with_extension(format!("tmp.{}", std::process::id()));
    let content = if enabled { "on\n" } else { "off\n" };
    fs::write(&tmp, content).map_err(|e| format!("Failed to write toggle file: {e}"))?;
    fs::rename(&tmp, &path).map_err(|e| format!("Failed to save toggle file: {e}"))?;
    Ok(enabled)
}

#[cfg(target_os = "linux")]
fn read_proc_start_ticks(pid: u32) -> Option<String> {
    let raw = fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
    let rparen = raw.rfind(')')?;
    let rest = raw.get(rparen + 2..)?;
    rest.split_whitespace().nth(19).map(str::to_string)
}

fn is_pid_alive(pid: u32, expected_start: &str) -> bool {
    if pid == 0 {
        return false;
    }
    #[cfg(target_os = "linux")]
    {
        match read_proc_start_ticks(pid) {
            Some(actual) => expected_start.is_empty() || actual == expected_start,
            None => false,
        }
    }
    #[cfg(all(unix, not(target_os = "linux")))]
    {
        let _ = expected_start;
        // SAFETY: signal 0 only checks process existence.
        unsafe { libc::kill(pid as libc::pid_t, 0) == 0 }
    }
    #[cfg(not(unix))]
    {
        let _ = (pid, expected_start);
        true
    }
}

pub fn read_agent_statuses_from(dir: &std::path::Path) -> Vec<AgentHookStatus> {
    let Ok(entries) = fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut statuses = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        if name.starts_with('.') || !name.ends_with(".json") {
            continue;
        }
        let Ok(raw) = fs::read_to_string(&path) else {
            continue;
        };
        let Ok(rec) = serde_json::from_str::<AgentHookStatus>(&raw) else {
            continue;
        };
        if !is_pid_alive(rec.pid, &rec.pid_start) {
            continue;
        }
        statuses.push(rec);
    }
    statuses.sort_by(|a, b| a.agent.to_lowercase().cmp(&b.agent.to_lowercase()));
    statuses
}

pub fn read_agent_statuses() -> Vec<AgentHookStatus> {
    read_agent_statuses_from(&status_dir())
}

pub fn watch_agent_statuses(app: AppHandle) -> Option<RecommendedWatcher> {
    let dir = status_dir();
    let _ = fs::create_dir_all(&dir);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&dir, fs::Permissions::from_mode(0o700));
    }

    let (tx, rx) = mpsc::channel::<()>();
    let mut watcher = RecommendedWatcher::new(
        move |res: notify::Result<Event>| {
            if let Ok(ev) = res {
                let touches_json = ev.paths.iter().any(|p| {
                    p.file_name()
                        .and_then(|n| n.to_str())
                        .map(|n| !n.starts_with('.') && n.ends_with(".json"))
                        .unwrap_or(false)
                });
                if touches_json {
                    let _ = tx.send(());
                }
            }
        },
        Config::default(),
    )
    .ok()?;

    if watcher.watch(&dir, RecursiveMode::NonRecursive).is_err() {
        return None;
    }

    // Debounce rapid hook bursts (e.g. PreToolUse/PostToolUse) on a quiet background thread.
    std::thread::spawn(move || {
        let mut last_emit = Instant::now() - Duration::from_secs(1);
        while rx.recv().is_ok() {
            // Drain coalesced notifications for 60ms.
            let deadline = Instant::now() + Duration::from_millis(60);
            loop {
                let rem = deadline.saturating_duration_since(Instant::now());
                if rem.is_zero() || rx.recv_timeout(rem).is_err() {
                    break;
                }
            }
            if last_emit.elapsed() < Duration::from_millis(50) {
                std::thread::sleep(Duration::from_millis(50));
            }
            let list = read_agent_statuses();
            let _ = app.emit("agent:status", list);
            last_emit = Instant::now();
        }
    });

    Some(watcher)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_live_status_and_skips_dead_pid() {
        let dir = std::env::temp_dir().join(format!("ronin-status-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();

        let my_pid = std::process::id();
        let live_json = serde_json::json!({
            "agent": "Vega",
            "tool": "codex",
            "state": "working",
            "event": "PreToolUse",
            "detail": "Bash",
            "pid": my_pid,
            "pidStart": "",
            "cwd": "/tmp/agent-Vega",
            "updatedAt": 1000.0,
            "stateSince": 990.0
        });
        let dead_json = serde_json::json!({
            "agent": "Ghost",
            "tool": "codex",
            "state": "working",
            "pid": 99999999,
            "pidStart": "1",
            "cwd": "/tmp/agent-Ghost",
            "updatedAt": 1000.0,
            "stateSince": 990.0
        });
        fs::write(dir.join("vega.json"), live_json.to_string()).unwrap();
        fs::write(dir.join("ghost.json"), dead_json.to_string()).unwrap();
        fs::write(dir.join(".ledger-last.json"), "{}").unwrap();

        let list = read_agent_statuses_from(&dir);
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].agent, "Vega");
        assert_eq!(list[0].state, "working");
        assert_eq!(list[0].detail, "Bash");

        let _ = fs::remove_dir_all(&dir);
    }
}
