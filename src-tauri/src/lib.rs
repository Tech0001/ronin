pub mod agent_status;
pub mod daemon_client;
pub mod files;
pub mod rex_client;
pub mod state;
pub mod theme;

use crate::agent_status::{
    get_ledger_hook_enabled, read_agent_statuses, set_ledger_hook_enabled, watch_agent_statuses,
    AgentHookStatus,
};
use crate::daemon_client::DaemonClient;
use crate::rex_client::RexClient;
use crate::files::{
    clipboard_read, clipboard_read_payload, clipboard_write, list_directory, live_process_cwd,
    open_external, quick_open_files, read_file_preview, read_git_branch, search_workspace,
    write_text_file, ClipboardPayload, DirEntryItem, FilePreviewResult, LaneGitInfo, QuickFileItem,
    SearchResponse,
};
use crate::state::{load_state, save_state, WindowGeometry, WorkspaceState};
use crate::theme::{load_theme, watch_omarchy_theme, ThemePalette};
use notify::RecommendedWatcher;
use ronin_daemon::agent::{foreground_agent, pi_copies_selection_on_select};
use ronin_daemon::protocol::{RemoteTerminal, StartTerminal, TerminalSnapshot};
use serde::Serialize;
use std::collections::HashMap;
use std::sync::Mutex;
use std::time::Duration;
use tauri::{Emitter, Manager, State};

struct AppState {
    daemon: DaemonClient,
    rex: RexClient,
    workspace: Mutex<WorkspaceState>,
    _theme_watcher: Mutex<Option<RecommendedWatcher>>,
    _status_watcher: Mutex<Option<RecommendedWatcher>>,
}

impl AppState {
    fn use_rex(&self) -> bool {
        self.workspace
            .lock()
            .unwrap()
            .settings
            .terminal_backend
            .eq_ignore_ascii_case("rex")
    }

    fn known_pid(&self, id: u32) -> Option<u32> {
        if self.use_rex() {
            self.rex.known_pid(id)
        } else {
            self.daemon.known_pid(id)
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct BootstrapPayload {
    version: String,
    home_dir: String,
    default_shell: String,
    workspace: WorkspaceState,
    theme: ThemePalette,
    connected: bool,
    daemon_pid: Option<u32>,
    runtime_dir: String,
    backend: String,
    terminals: Vec<RemoteTerminal>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct DaemonStatus {
    connected: bool,
    pid: Option<u32>,
    runtime_dir: String,
    backend: String,
}

fn platform_default_shell() -> String {
    #[cfg(windows)]
    {
        std::env::var("COMSPEC").unwrap_or_else(|_| "powershell.exe".into())
    }
    #[cfg(not(windows))]
    {
        std::env::var("SHELL").unwrap_or_else(|_| "/bin/bash".into())
    }
}

#[tauri::command]
async fn app_bootstrap(state: State<'_, AppState>) -> Result<BootstrapPayload, String> {
    let workspace = state.workspace.lock().unwrap().clone();
    let use_rex = workspace.settings.terminal_backend.eq_ignore_ascii_case("rex");
    state.daemon.set_active(!use_rex);
    state.rex.set_active(use_rex);

    let theme = load_theme();
    let terminals = if use_rex {
        state.rex.list().await.unwrap_or_default()
    } else {
        state.daemon.list().await.unwrap_or_default()
    };
    let home_dir = dirs::home_dir()
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_else(|| "/".into());
    let default_shell = platform_default_shell();

    let (connected, daemon_pid, runtime_dir, backend) = if use_rex {
        (
            state.rex.is_connected(),
            None,
            state.rex.socket_path_string(),
            "rex".into(),
        )
    } else {
        (
            state.daemon.is_connected(),
            state.daemon.daemon_pid(),
            state.daemon.runtime_dir_string(),
            "daemon".into(),
        )
    };

    Ok(BootstrapPayload {
        version: env!("CARGO_PKG_VERSION").to_string(),
        home_dir,
        default_shell,
        workspace,
        theme,
        connected,
        daemon_pid,
        runtime_dir,
        backend,
        terminals,
    })
}

#[tauri::command]
async fn workspace_save(
    mut workspace: WorkspaceState,
    app: tauri::AppHandle,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let (snapshot, backend_changed, next_is_rex) = {
        let mut guard = state.workspace.lock().unwrap();
        let prev_is_rex = guard
            .settings
            .terminal_backend
            .eq_ignore_ascii_case("rex");
        let next_is_rex = workspace
            .settings
            .terminal_backend
            .eq_ignore_ascii_case("rex");
        if workspace.window.is_none() {
            workspace.window = guard.window.clone();
        }
        *guard = workspace.clone();
        (workspace, prev_is_rex != next_is_rex, next_is_rex)
    };
    tokio::task::spawn_blocking(move || save_state(&snapshot))
        .await
        .map_err(|e| format!("Task join error: {e}"))??;

    if backend_changed {
        state.daemon.set_active(!next_is_rex);
        state.rex.set_active(next_is_rex);
        let terminals = if next_is_rex {
            match state.rex.list().await {
                Ok(list) => {
                    let _ = app.emit("daemon:connection", "connected");
                    list
                }
                Err(_) => {
                    let _ = app.emit("daemon:connection", "reconnecting");
                    Vec::new()
                }
            }
        } else {
            match state.daemon.list().await {
                Ok(list) => {
                    let _ = app.emit("daemon:connection", "connected");
                    list
                }
                Err(_) => {
                    let _ = app.emit("daemon:connection", "reconnecting");
                    Vec::new()
                }
            }
        };
        let _ = app.emit("daemon:state", terminals);
    }
    Ok(())
}

#[tauri::command]
async fn agent_status_list() -> Result<Vec<AgentHookStatus>, String> {
    tokio::task::spawn_blocking(read_agent_statuses)
        .await
        .map_err(|e| format!("Task join error: {e}"))
}

#[tauri::command]
async fn agent_hooks(tool: Option<String>) -> Result<serde_json::Value, String> {
    tokio::task::spawn_blocking(move || agent_status::configure_hooks(tool))
        .await
        .map_err(|e| format!("Task join error: {e}"))?
}

#[tauri::command]
async fn ledger_hook_get() -> Result<bool, String> {
    tokio::task::spawn_blocking(get_ledger_hook_enabled)
        .await
        .map_err(|e| format!("Task join error: {e}"))
}

#[tauri::command]
async fn ledger_hook_set(enabled: bool) -> Result<bool, String> {
    tokio::task::spawn_blocking(move || set_ledger_hook_enabled(enabled))
        .await
        .map_err(|e| format!("Task join error: {e}"))?
}

#[tauri::command]
fn theme_get() -> ThemePalette {
    load_theme()
}

#[tauri::command]
async fn daemon_status(state: State<'_, AppState>) -> Result<DaemonStatus, String> {
    if state.use_rex() {
        Ok(DaemonStatus {
            connected: state.rex.is_connected(),
            pid: None,
            runtime_dir: state.rex.socket_path_string(),
            backend: "rex".into(),
        })
    } else {
        Ok(DaemonStatus {
            connected: state.daemon.is_connected(),
            pid: state.daemon.daemon_pid(),
            runtime_dir: state.daemon.runtime_dir_string(),
            backend: "daemon".into(),
        })
    }
}

#[tauri::command]
async fn daemon_list(state: State<'_, AppState>) -> Result<Vec<RemoteTerminal>, String> {
    if state.use_rex() {
        state.rex.list().await
    } else {
        state.daemon.list().await
    }
}

#[tauri::command]
async fn terminal_start(
    id: u32,
    cwd: String,
    cols: Option<u16>,
    rows: Option<u16>,
    state: State<'_, AppState>,
) -> Result<RemoteTerminal, String> {
    let (shell_setting, lane_name, use_rex) = {
        let guard = state.workspace.lock().unwrap();
        let shell = guard.settings.shell.trim().to_string();
        let name = guard
            .lanes
            .iter()
            .find(|l| l.process_id == id)
            .map(|l| l.name.clone());
        let use_rex = guard
            .settings
            .terminal_backend
            .eq_ignore_ascii_case("rex");
        (shell, name, use_rex)
    };
    let shell = if !shell_setting.is_empty() {
        shell_setting
    } else {
        platform_default_shell()
    };
    let env: HashMap<String, String> = std::env::vars().collect();
    let req = StartTerminal {
        id,
        cwd,
        shell,
        env,
        cols,
        rows,
    };
    if use_rex {
        state.rex.start(req, lane_name).await
    } else {
        state.daemon.start(req).await
    }
}

#[tauri::command]
async fn terminal_attach(id: u32, state: State<'_, AppState>) -> Result<TerminalSnapshot, String> {
    if state.use_rex() {
        state.rex.attach(id).await
    } else {
        state.daemon.attach(id).await
    }
}

#[tauri::command]
async fn terminal_detach(id: u32, state: State<'_, AppState>) -> Result<(), String> {
    if state.use_rex() {
        state.rex.detach(id).await
    } else {
        state.daemon.detach(id).await
    }
}

#[tauri::command]
async fn terminal_write(id: u32, data: String, state: State<'_, AppState>) -> Result<(), String> {
    if state.use_rex() {
        state.rex.write(id, data).await
    } else {
        state.daemon.write(id, data).await
    }
}

#[tauri::command]
async fn terminal_resize(
    id: u32,
    cols: u16,
    rows: u16,
    state: State<'_, AppState>,
) -> Result<(), String> {
    if state.use_rex() {
        state.rex.resize(id, cols, rows).await
    } else {
        state.daemon.resize(id, cols, rows).await
    }
}

#[tauri::command]
async fn terminal_kill(id: u32, state: State<'_, AppState>) -> Result<(), String> {
    if state.use_rex() {
        state.rex.kill(id).await
    } else {
        state.daemon.kill(id).await
    }
}

#[tauri::command]
async fn terminal_refresh_display(id: u32, state: State<'_, AppState>) -> Result<(), String> {
    let use_rex = state.use_rex();
    let terminals = if use_rex {
        state.rex.list().await?
    } else {
        state.daemon.list().await?
    };
    if let Some(t) = terminals.into_iter().find(|t| t.id == id && t.running) {
        let nudged = if t.cols < 1000 { t.cols + 1 } else { t.cols - 1 };
        if use_rex {
            let _ = state.rex.resize(id, nudged, t.rows).await;
            tokio::time::sleep(Duration::from_millis(140)).await;
            let _ = state.rex.resize(id, t.cols, t.rows).await;
        } else {
            let _ = state.daemon.resize(id, nudged, t.rows).await;
            tokio::time::sleep(Duration::from_millis(140)).await;
            let _ = state.daemon.resize(id, t.cols, t.rows).await;
        }
    }
    Ok(())
}

/// Pi-aware terminal copy:
/// 1) Non-empty xterm selection -> write directly to system clipboard.
/// 2) Empty selection + live foreground process is Pi + Pi's fullscreenCopyOnSelect is false -> send Ctrl+X (`\x18`).
/// 3) Otherwise do nothing so existing clipboard contents stay intact.
#[tauri::command]
async fn terminal_copy(
    id: u32,
    selection: String,
    cwd: Option<String>,
    state: State<'_, AppState>,
) -> Result<String, String> {
    if !selection.is_empty() {
        tokio::task::spawn_blocking(move || clipboard_write(&selection))
            .await
            .map_err(|e| format!("Task join error: {e}"))??;
        return Ok("clipboard".into());
    }
    let shell_pid = state.known_pid(id);
    if let Some(pid) = shell_pid {
        let is_pi = tokio::task::spawn_blocking(move || foreground_agent(pid))
            .await
            .ok()
            .flatten()
            .as_deref()
            == Some("Pi");
        if is_pi {
            let cwd_clone = cwd.clone();
            let auto_copy = tokio::task::spawn_blocking(move || {
                pi_copies_selection_on_select(cwd_clone.as_deref())
            })
            .await
            .unwrap_or(true);
            if !auto_copy {
                if state.use_rex() {
                    state.rex.write(id, "\x18".into()).await?;
                } else {
                    state.daemon.write(id, "\x18".into()).await?;
                }
                return Ok("pi".into());
            }
        }
    }
    Ok("none".into())
}

#[tauri::command]
async fn daemon_stop_all(state: State<'_, AppState>) -> Result<(), String> {
    if state.use_rex() {
        state.rex.stop_all().await
    } else {
        state.daemon.stop_all().await
    }
}

#[tauri::command]
async fn daemon_restart(state: State<'_, AppState>) -> Result<DaemonStatus, String> {
    if state.use_rex() {
        state.rex.reconnect().await?;
        Ok(DaemonStatus {
            connected: state.rex.is_connected(),
            pid: None,
            runtime_dir: state.rex.socket_path_string(),
            backend: "rex".into(),
        })
    } else {
        state.daemon.restart().await?;
        Ok(DaemonStatus {
            connected: state.daemon.is_connected(),
            pid: state.daemon.daemon_pid(),
            runtime_dir: state.daemon.runtime_dir_string(),
            backend: "daemon".into(),
        })
    }
}

#[tauri::command]
async fn fs_list_dir(path: String, show_hidden: bool) -> Result<Vec<DirEntryItem>, String> {
    tokio::task::spawn_blocking(move || list_directory(&path, show_hidden))
        .await
        .map_err(|e| format!("Task join error: {e}"))?
}

#[tauri::command]
async fn fs_search(
    roots: Vec<String>,
    query: String,
    case_sensitive: bool,
    use_regex: bool,
    include_glob: String,
) -> Result<SearchResponse, String> {
    tokio::task::spawn_blocking(move || {
        search_workspace(&roots, &query, case_sensitive, use_regex, &include_glob)
    })
    .await
    .map_err(|e| format!("Task join error: {e}"))?
}

#[tauri::command]
async fn fs_quick_open(roots: Vec<String>, query: String) -> Result<Vec<QuickFileItem>, String> {
    tokio::task::spawn_blocking(move || quick_open_files(&roots, &query))
        .await
        .map_err(|e| format!("Task join error: {e}"))?
}

#[tauri::command]
async fn fs_preview_file(
    path: String,
    cwd: Option<String>,
    fallback_roots: Option<Vec<String>>,
    line: Option<usize>,
    column: Option<usize>,
) -> Result<FilePreviewResult, String> {
    let roots = fallback_roots.unwrap_or_default();
    tokio::task::spawn_blocking(move || {
        read_file_preview(&path, cwd.as_deref(), &roots, line, column)
    })
    .await
    .map_err(|e| format!("Task join error: {e}"))
}

#[tauri::command]
async fn fs_write_file(path: String, content: String) -> Result<(), String> {
    tokio::task::spawn_blocking(move || write_text_file(&path, &content))
        .await
        .map_err(|e| format!("Task join error: {e}"))?
}

#[tauri::command]
async fn fs_git_branches(paths: Vec<String>) -> Result<HashMap<String, String>, String> {
    tokio::task::spawn_blocking(move || {
        let mut out = HashMap::new();
        for p in paths {
            if let Some((branch, _)) = read_git_branch(&p) {
                out.insert(p, branch);
            }
        }
        out
    })
    .await
    .map_err(|e| format!("Task join error: {e}"))
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct LaneGitQuery {
    id: u32,
    cwd: String,
    project_dir: Option<String>,
}

#[tauri::command]
async fn fs_lane_git_info(
    lanes: Vec<LaneGitQuery>,
    state: State<'_, AppState>,
) -> Result<Vec<LaneGitInfo>, String> {
    let queries: Vec<(u32, String, Option<String>, Option<u32>)> = lanes
        .into_iter()
        .map(|l| {
            let pid = state.known_pid(l.id);
            (l.id, l.cwd, l.project_dir, pid)
        })
        .collect();
    tokio::task::spawn_blocking(move || {
        queries
            .into_iter()
            .map(|(id, cwd, project_dir, pid)| {
                let live_cwd = pid.and_then(live_process_cwd);
                // Prefer linked project_dir if set, else live shell cwd, else configured cwd.
                let git = project_dir
                    .as_deref()
                    .filter(|s| !s.trim().is_empty())
                    .and_then(read_git_branch)
                    .or_else(|| live_cwd.as_deref().and_then(read_git_branch))
                    .or_else(|| read_git_branch(&cwd));
                let (branch, repo_name) = match git {
                    Some((b, r)) => (Some(b), Some(r)),
                    None => (None, None),
                };
                LaneGitInfo {
                    id,
                    branch,
                    repo_name,
                    live_cwd,
                }
            })
            .collect()
    })
    .await
    .map_err(|e| format!("Task join error: {e}"))
}

#[tauri::command]
async fn fs_open_external(
    target: String,
    cwd: Option<String>,
    fallback_roots: Option<Vec<String>>,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let roots = fallback_roots.unwrap_or_default();
    let editor = state
        .workspace
        .lock()
        .unwrap()
        .settings
        .external_editor
        .clone();
    tokio::task::spawn_blocking(move || {
        let editor_opt = (!editor.trim().is_empty()).then_some(editor.as_str());
        open_external(&target, cwd.as_deref(), &roots, editor_opt)
    })
    .await
    .map_err(|e| format!("Task join error: {e}"))?
}

#[tauri::command]
fn fs_is_dir(path: String) -> bool {
    std::path::Path::new(&path).is_dir()
}

#[tauri::command]
async fn sys_clipboard_read() -> Result<String, String> {
    tokio::task::spawn_blocking(clipboard_read)
        .await
        .map_err(|e| format!("Task join error: {e}"))?
}

#[tauri::command]
async fn sys_clipboard_read_payload() -> Result<ClipboardPayload, String> {
    tokio::task::spawn_blocking(clipboard_read_payload)
        .await
        .map_err(|e| format!("Task join error: {e}"))?
}

#[tauri::command]
async fn sys_clipboard_write(text: String) -> Result<(), String> {
    tokio::task::spawn_blocking(move || clipboard_write(&text))
        .await
        .map_err(|e| format!("Task join error: {e}"))?
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            let handle = app.handle().clone();
            let daemon = DaemonClient::new(handle.clone());
            let rex = RexClient::new(handle.clone());
            let watcher = watch_omarchy_theme(handle.clone());
            let status_watcher = watch_agent_statuses(handle.clone());
            let workspace = load_state();
            let use_rex = workspace
                .settings
                .terminal_backend
                .eq_ignore_ascii_case("rex");
            daemon.set_active(!use_rex);
            rex.set_active(use_rex);
            let saved_window = workspace.window.clone();
            app.manage(AppState {
                daemon,
                rex,
                workspace: Mutex::new(workspace),
                _theme_watcher: Mutex::new(watcher),
                _status_watcher: Mutex::new(status_watcher),
            });

            if let Some(main_win) = app.get_webview_window("main") {
                if let Some(geom) = saved_window {
                    if geom.maximized {
                        let _ = main_win.maximize();
                    } else if geom.width >= 760 && geom.height >= 500 {
                        let _ = main_win.set_size(tauri::Size::Logical(tauri::LogicalSize::new(
                            f64::from(geom.width),
                            f64::from(geom.height),
                        )));
                    }
                }
                let win_handle = main_win.clone();
                let app_handle = handle.clone();
                main_win.on_window_event(move |event| {
                    if matches!(
                        event,
                        tauri::WindowEvent::Resized(_) | tauri::WindowEvent::CloseRequested { .. }
                    ) {
                        let maximized = win_handle.is_maximized().unwrap_or(false);
                        let state = app_handle.state::<AppState>();
                        let mut guard = state.workspace.lock().unwrap();
                        let next_geom = if maximized {
                            let prev = guard.window.clone().unwrap_or(WindowGeometry {
                                width: 1360,
                                height: 860,
                                maximized: true,
                            });
                            WindowGeometry {
                                width: prev.width,
                                height: prev.height,
                                maximized: true,
                            }
                        } else if let (Ok(phys), Ok(scale)) =
                            (win_handle.inner_size(), win_handle.scale_factor())
                        {
                            let log = phys.to_logical::<u32>(scale);
                            if log.width >= 760 && log.height >= 500 {
                                WindowGeometry {
                                    width: log.width,
                                    height: log.height,
                                    maximized: false,
                                }
                            } else {
                                return;
                            }
                        } else {
                            return;
                        };
                        guard.window = Some(next_geom);
                        if matches!(event, tauri::WindowEvent::CloseRequested { .. }) {
                            let _ = save_state(&guard);
                        }
                    }
                });
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            app_bootstrap,
            workspace_save,
            theme_get,
            agent_status_list,
            agent_hooks,
            ledger_hook_get,
            ledger_hook_set,
            daemon_status,
            daemon_list,
            daemon_stop_all,
            daemon_restart,
            terminal_start,
            terminal_attach,
            terminal_detach,
            terminal_write,
            terminal_resize,
            terminal_kill,
            terminal_refresh_display,
            terminal_copy,
            fs_list_dir,
            fs_search,
            fs_quick_open,
            fs_preview_file,
            fs_write_file,
            fs_git_branches,
            fs_lane_git_info,
            fs_open_external,
            fs_is_dir,
            sys_clipboard_read,
            sys_clipboard_read_payload,
            sys_clipboard_write,
        ])
        .run(tauri::generate_context!())
        .expect("error while running Ronin");
}
