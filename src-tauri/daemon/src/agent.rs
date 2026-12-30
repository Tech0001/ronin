use std::fs;
use std::path::{Path, PathBuf};

fn basename_lower(value: &str) -> String {
    let normalized = value.replace('\\', "/");
    let base = normalized.rsplit('/').next().unwrap_or("");
    let lower = base.to_lowercase();
    lower.strip_suffix(".exe").unwrap_or(&lower).to_string()
}

fn known_agent(name: &str) -> Option<&'static str> {
    match name {
        "claude" => Some("Claude"),
        "codex" | "codex-cli" => Some("Codex"),
        "agy" | "antigravity" => Some("Antigravity"),
        "grok" => Some("Grok"),
        "pi" => Some("Pi"),
        "omp" => Some("omp"),
        "gemini" => Some("Gemini"),
        "aider" => Some("Aider"),
        "opencode" => Some("OpenCode"),
        "goose" => Some("Goose"),
        "cursor-agent" => Some("Cursor"),
        _ => None,
    }
}

pub fn agent_from_argv(argv: &[String]) -> Option<String> {
    let first = argv.first().map(|s| s.as_str()).unwrap_or("");
    let executable = basename_lower(first);
    if let Some(agent) = known_agent(&executable) {
        return Some(agent.to_string());
    }
    if !matches!(
        executable.as_str(),
        "node" | "nodejs" | "bun" | "python" | "python3"
    ) {
        return None;
    }
    let script = argv
        .iter()
        .skip(1)
        .find(|arg| !arg.starts_with('-'))
        .map(|s| s.as_str())
        .unwrap_or("");
    if script.contains("/@anthropic-ai/claude-code/") || script.contains("\\@anthropic-ai\\claude-code\\") {
        return Some("Claude".to_string());
    }
    if script.contains("/@openai/codex/") || script.contains("\\@openai\\codex\\") {
        return Some("Codex".to_string());
    }
    if script.contains("/@google/gemini-cli/") || script.contains("\\@google\\gemini-cli\\") {
        return Some("Gemini".to_string());
    }
    let base = basename_lower(script);
    let stem = base
        .strip_suffix(".js")
        .or_else(|| base.strip_suffix(".mjs"))
        .or_else(|| base.strip_suffix(".cjs"))
        .or_else(|| base.strip_suffix(".py"))
        .unwrap_or(&base);
    known_agent(stem).map(str::to_string)
}

#[cfg(target_os = "linux")]
fn cmdline_argv(pid: u32) -> Option<Vec<String>> {
    let cmdline_bytes = fs::read(format!("/proc/{pid}/cmdline")).ok()?;
    let argv: Vec<String> = cmdline_bytes
        .split(|&b| b == 0)
        .filter(|part| !part.is_empty())
        .map(|part| String::from_utf8_lossy(part).into_owned())
        .collect();
    if argv.is_empty() {
        None
    } else {
        Some(argv)
    }
}

#[cfg(target_os = "linux")]
fn direct_children(pid: u32) -> Vec<u32> {
    let mut out = Vec::new();
    let Ok(tasks) = fs::read_dir(format!("/proc/{pid}/task")) else {
        return out;
    };
    for task in tasks.flatten() {
        let Ok(raw) = fs::read_to_string(task.path().join("children")) else {
            continue;
        };
        for tok in raw.split_whitespace() {
            if let Ok(child) = tok.parse::<u32>() {
                if child != pid && !out.contains(&child) {
                    out.push(child);
                }
            }
        }
    }
    out
}

#[cfg(target_os = "linux")]
fn find_agent_in_subtree(root_pid: u32, max_depth: usize) -> Option<String> {
    let mut frontier = vec![root_pid];
    let mut visited = Vec::with_capacity(8);
    for depth in 0..=max_depth {
        let mut next = Vec::new();
        for pid in frontier {
            if visited.contains(&pid) {
                continue;
            }
            visited.push(pid);
            if let Some(argv) = cmdline_argv(pid) {
                if let Some(agent) = agent_from_argv(&argv) {
                    return Some(agent);
                }
            }
            if depth < max_depth {
                next.extend(direct_children(pid));
            }
        }
        if next.is_empty() {
            break;
        }
        frontier = next;
    }
    None
}

/// Inspect the terminal's foreground process group (and wrapper children such as `orrery`) on Linux (`/proc`).
#[cfg(target_os = "linux")]
pub fn foreground_agent(shell_pid: u32) -> Option<String> {
    if shell_pid == 0 {
        return None;
    }
    let stat_text = fs::read_to_string(format!("/proc/{shell_pid}/stat")).ok()?;
    let rparen = stat_text.rfind(')')?;
    let after = stat_text.get(rparen + 2..)?;
    let fields: Vec<&str> = after.split_whitespace().collect();
    let tpgid: u32 = fields.get(5)?.parse().ok()?;
    if tpgid == 0 || tpgid == shell_pid {
        return None;
    }
    find_agent_in_subtree(tpgid, 3)
}

/// Inspect foreground process group on macOS via `ps`.
#[cfg(target_os = "macos")]
pub fn foreground_agent(shell_pid: u32) -> Option<String> {
    use std::process::Command;
    if shell_pid == 0 {
        return None;
    }
    let tpgid_out = Command::new("ps")
        .args(["-o", "tpgid=", "-p", &shell_pid.to_string()])
        .output()
        .ok()?;
    let tpgid: u32 = String::from_utf8_lossy(&tpgid_out.stdout)
        .trim()
        .parse()
        .ok()?;
    if tpgid == 0 || tpgid == shell_pid {
        return None;
    }
    let args_out = Command::new("ps")
        .args(["-o", "args=", "-p", &tpgid.to_string()])
        .output()
        .ok()?;
    let line = String::from_utf8_lossy(&args_out.stdout);
    let argv: Vec<String> = line.split_whitespace().map(str::to_string).collect();
    agent_from_argv(&argv)
}

#[cfg(not(any(target_os = "linux", target_os = "macos")))]
pub fn foreground_agent(_shell_pid: u32) -> Option<String> {
    None
}

/// Inspect foreground process groups for multiple shells at once.
/// On macOS this runs a single `ps` snapshot instead of spawning 2 processes per lane.
pub fn foreground_agents_batch(shell_pids: &[(u32, u32)]) -> Vec<(u32, Option<String>)> {
    #[cfg(target_os = "macos")]
    {
        use std::collections::HashMap;
        use std::process::Command;
        let Ok(out) = Command::new("ps")
            .args(["-axo", "pid=,tpgid=,args="])
            .output()
        else {
            return shell_pids.iter().map(|&(id, _)| (id, None)).collect();
        };
        let text = String::from_utf8_lossy(&out.stdout);
        let mut tpgid_by_pid: HashMap<u32, u32> = HashMap::new();
        let mut args_by_pid: HashMap<u32, Vec<String>> = HashMap::new();
        for line in text.lines() {
            let mut parts = line.split_whitespace();
            let Some(pid) = parts.next().and_then(|s| s.parse::<u32>().ok()) else {
                continue;
            };
            let Some(tpgid) = parts.next().and_then(|s| s.parse::<u32>().ok()) else {
                continue;
            };
            tpgid_by_pid.insert(pid, tpgid);
            let argv: Vec<String> = parts.map(str::to_string).collect();
            if !argv.is_empty() {
                args_by_pid.insert(pid, argv);
            }
        }
        return shell_pids
            .iter()
            .map(|&(id, spid)| {
                let agent = tpgid_by_pid
                    .get(&spid)
                    .copied()
                    .filter(|&tg| tg > 0 && tg != spid)
                    .and_then(|tg| args_by_pid.get(&tg))
                    .and_then(|argv| agent_from_argv(argv));
                (id, agent)
            })
            .collect();
    }
    #[cfg(not(target_os = "macos"))]
    {
        shell_pids
            .iter()
            .map(|&(id, pid)| (id, foreground_agent(pid)))
            .collect()
    }
}

pub fn pi_copies_selection_on_select(cwd: Option<&str>) -> bool {
    let agent_dir = std::env::var_os("PI_CODING_AGENT_DIR")
        .map(PathBuf::from)
        .or_else(|| dirs::home_dir().map(|h| h.join(".pi").join("agent")));

    let mut files: Vec<PathBuf> = Vec::new();
    if let Some(dir) = agent_dir {
        files.push(dir.join("settings.json"));
    }
    if let Some(dir) = cwd {
        files.push(Path::new(dir).join(".pi").join("settings.json"));
    }

    let mut enabled = true; // Pi's default in fullscreen mode.
    for file in files {
        if let Ok(text) = fs::read_to_string(&file) {
            if let Ok(val) = serde_json::from_str::<serde_json::Value>(&text) {
                if let Some(flag) = val.get("fullscreenCopyOnSelect").and_then(|v| v.as_bool()) {
                    enabled = flag;
                }
            }
        }
    }
    enabled
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detects_direct_and_wrapped_agents() {
        assert_eq!(
            agent_from_argv(&["/usr/local/bin/codex".into(), "resume".into()]).as_deref(),
            Some("Codex")
        );
        assert_eq!(
            agent_from_argv(&[
                "node".into(),
                "/home/pc/.local/share/mise/installs/pi/latest/pi".into()
            ])
            .as_deref(),
            Some("Pi")
        );
        assert_eq!(
            agent_from_argv(&[
                "node".into(),
                "--no-warnings".into(),
                "/usr/lib/node_modules/@anthropic-ai/claude-code/cli.js".into()
            ])
            .as_deref(),
            Some("Claude")
        );
        assert_eq!(agent_from_argv(&["bash".into(), "-il".into()]), None);
    }
}
