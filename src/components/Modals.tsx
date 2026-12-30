import React, { useEffect, useRef, useState } from 'react';
import type { AppSettings, CanvasTab, DaemonStatus, Lane, ThemePalette } from '../types';
import { api } from '../lib/api';
import { baseName, shortenHome } from '../lib/terminalFiles';
import { Icon } from './Icon';

export function LaneModal({
  mode,
  initialKind,
  initialCwd,
  initialTabId,
  tabs,
  lane,
  folders,
  homeDir,
  onSave,
  onClose,
}: {
  mode: 'create' | 'edit';
  initialKind: 'terminal' | 'agent';
  initialCwd: string;
  initialTabId: string;
  tabs: CanvasTab[];
  lane?: Lane;
  folders: string[];
  homeDir: string;
  onSave: (data: {
    name: string;
    kind: 'terminal' | 'agent';
    command: string;
    cwd: string;
    projectDir?: string;
    tabId: string;
  }) => Promise<void>;
  onClose: () => void;
}) {
  const [name, setName] = useState(
    lane?.name ?? (initialKind === 'agent' ? 'Agent' : baseName(initialCwd) || 'Terminal'),
  );
  const [kind, setKind] = useState<'terminal' | 'agent'>(lane?.kind ?? initialKind);
  const [command, setCommand] = useState(lane?.command ?? '');
  const [cwd, setCwd] = useState(lane?.cwd ?? initialCwd);
  const [projectDir, setProjectDir] = useState(lane?.projectDir ?? '');
  const [tabId, setTabId] = useState(lane?.tabId ?? initialTabId);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const nameRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    nameRef.current?.select();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [onClose]);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmedName = name.trim();
    const trimmedCwd = cwd.trim();
    const trimmedProject = projectDir.trim();
    if (!trimmedName) {
      setError('Enter a name for this lane.');
      return;
    }
    const okDir = await api.isDir(trimmedCwd).catch(() => false);
    if (!okDir) {
      setError('Working directory does not exist or is not a folder.');
      return;
    }
    if (trimmedProject) {
      const okProj = await api.isDir(trimmedProject).catch(() => false);
      if (!okProj) {
        setError('Project repo folder does not exist or is not a folder.');
        return;
      }
    }
    setSaving(true);
    try {
      await onSave({
        name: trimmedName,
        kind,
        command: command.trim(),
        cwd: trimmedCwd,
        projectDir: trimmedProject || undefined,
        tabId,
      });
      onClose();
    } catch (err) {
      setError(String(err));
      setSaving(false);
    }
  };

  return (
    <div
      className="modal-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <form
        className="dialog-card"
        onSubmit={(e) => void submit(e)}
        onKeyDown={(e) => e.stopPropagation()}
      >
        <header className="dialog-head">
          <strong>{mode === 'create' ? `New ${kind} lane` : `Edit ${lane?.name}`}</strong>
          <button type="button" className="icon-btn" onClick={onClose}>
            <Icon name="close" size={14} />
          </button>
        </header>

        <div className="dialog-body">
          <label className="field">
            <span>Name</span>
            <input
              ref={nameRef}
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="e.g. Vega, Backend, Shell"
            />
          </label>

          <div className="field">
            <span>Type</span>
            <div className="segmented">
              <button
                type="button"
                className={kind === 'terminal' ? 'active' : ''}
                onClick={() => setKind('terminal')}
              >
                <Icon name="terminal" size={13} />
                Terminal
              </button>
              <button
                type="button"
                className={kind === 'agent' ? 'active' : ''}
                onClick={() => setKind('agent')}
              >
                <Icon name="agent" size={13} />
                Agent
              </button>
            </div>
          </div>

          <label className="field">
            <span>Launch command (optional — used by Run command, Start opens a shell)</span>
            <input
              value={command}
              onChange={(e) => setCommand(e.target.value)}
              placeholder="claude, codex resume, pi, npm run dev…"
            />
            <div className="chip-row">
              {['claude', 'codex resume', 'pi', 'gemini'].map((preset) => (
                <button
                  key={preset}
                  type="button"
                  className="chip"
                  onClick={() => {
                    setCommand(preset);
                    setKind('agent');
                  }}
                >
                  {preset}
                </button>
              ))}
            </div>
          </label>

          <label className="field">
            <span>Working directory</span>
            <div className="input-with-btn">
              <input value={cwd} onChange={(e) => setCwd(e.target.value)} />
              <button
                type="button"
                onClick={() => {
                  void api.pickFolder(cwd || homeDir).then((picked) => {
                    if (picked) setCwd(picked);
                  });
                }}
              >
                Browse…
              </button>
            </div>
            {folders.length > 0 && (
              <div className="chip-row">
                {folders.map((folder) => (
                  <button
                    key={folder}
                    type="button"
                    className={`chip${cwd === folder ? ' active' : ''}`}
                    title={folder}
                    onClick={() => {
                      setCwd(folder);
                      if (mode === 'create' && (name === 'Terminal' || name === 'Agent')) {
                        setName(baseName(folder));
                      }
                    }}
                  >
                    {shortenHome(folder, homeDir)}
                  </button>
                ))}
              </div>
            )}
          </label>

          <label className="field">
            <span>
              Project repo folder (optional — shows git branch &amp; resolves links when agent runs
              from a separate folder)
            </span>
            <div className="input-with-btn">
              <input
                value={projectDir}
                placeholder="Same as working directory"
                onChange={(e) => setProjectDir(e.target.value)}
              />
              {projectDir && (
                <button type="button" onClick={() => setProjectDir('')}>
                  Clear
                </button>
              )}
              <button
                type="button"
                onClick={() => {
                  void api.pickFolder(projectDir || folders[0] || homeDir).then((picked) => {
                    if (picked) setProjectDir(picked);
                  });
                }}
              >
                Browse…
              </button>
            </div>
            {folders.length > 0 && (
              <div className="chip-row">
                {folders.map((folder) => (
                  <button
                    key={folder}
                    type="button"
                    className={`chip${projectDir === folder ? ' active' : ''}`}
                    title={folder}
                    onClick={() => setProjectDir(projectDir === folder ? '' : folder)}
                  >
                    {baseName(folder)}
                  </button>
                ))}
              </div>
            )}
          </label>

          {tabs.length > 1 && (
            <div className="field">
              <span>Canvas tab</span>
              <div className="segmented">
                {tabs.map((t) => (
                  <button
                    key={t.id}
                    type="button"
                    className={tabId === t.id ? 'active' : ''}
                    onClick={() => setTabId(t.id)}
                  >
                    {t.name}
                  </button>
                ))}
              </div>
            </div>
          )}

          {error && <div className="form-error">{error}</div>}
        </div>

        <footer className="dialog-foot">
          <button type="button" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="btn-accent" disabled={saving}>
            {mode === 'create' ? 'Create lane' : 'Save changes'}
          </button>
        </footer>
      </form>
    </div>
  );
}

type SettingsSectionId = 'general' | 'appearance' | 'agents' | 'backend';

function ToggleSwitch({
  checked,
  label,
  onChange,
}: {
  checked: boolean;
  label: string;
  onChange: (next: boolean) => void;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      className={`switch-btn${checked ? ' on' : ''}`}
      onClick={() => onChange(!checked)}
    >
      <span className="switch-thumb" />
    </button>
  );
}

function AgentHookSetup({ count }: { count: number }) {
  const [status, setStatus] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState('');
  const [updated, setUpdated] = useState('');

  async function inspect(tool: string | null = null) {
    setBusy(true);
    setError('');
    setUpdated('');
    try {
      const next = await api.agentHooks(tool);
      setStatus(next);
      if (tool && next[tool] === 'installed') setUpdated(tool);
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }

  useEffect(() => { void inspect(); }, []);
  const configured = Object.values(status).includes('installed');
  const clients = [
    ['codex', 'Codex', '~/.codex/hooks.json'],
    ['claude', 'Claude Code', '~/.claude/settings.json'],
    ['agy', 'Antigravity', '~/.gemini/config/hooks.json'],
  ];

  return (
    <div className="settings-card">
      <div className="setting-item">
        <div className="setting-copy">
          <strong>Live hook status</strong>
          <small role="status">
            {error || (count ? `${count} agent${count === 1 ? '' : 's'} reporting via hooks`
              : busy ? 'Checking hook files…'
              : configured ? 'Waiting for an agent turn. Restart the client after installing hooks.'
              : 'Hooks not installed. Choose a client below to enable sidebar updates.')}
          </small>
        </div>
        <button disabled={busy} onClick={() => void inspect()}>Recheck</button>
      </div>
      {clients.map(([id, name, file]) => {
        const value = status[id];
        if (!value) return null;
        const installed = value === 'installed';
        const canInstall = value === 'missing' || value === 'repair';
        return (
          <div className="setting-item" key={id}>
            <div className="setting-copy">
              <strong>{name}</strong>
              <small>{installed ? 'Configured' : canInstall ? 'Setup needed' : value}</small>
              {canInstall && <small>{file}</small>}
              {updated === id && <small>Restart {name} to reload hooks.</small>}
              {installed && id === 'codex' && (
                <small>Open /hooks in Codex to review and trust the Ronin commands.</small>
              )}
            </div>
            {canInstall && (
              <button className="btn-accent" disabled={busy} onClick={() => void inspect(id)}>
                {value === 'repair' ? 'Repair hooks' : 'Install hooks'}
              </button>
            )}
          </div>
        );
      })}
    </div>
  );
}

export function SettingsModal({
  version,
  settings,
  defaultShell,
  theme,
  daemon,
  runningCount,
  ledgerHookEnabled,
  hookTrackedCount,
  onToggleLedgerHook,
  onChangeSettings,
  onStopAll,
  onRestartDaemon,
  onClose,
}: {
  version: string;
  settings: AppSettings;
  defaultShell: string;
  theme: ThemePalette;
  daemon: DaemonStatus;
  runningCount: number;
  ledgerHookEnabled: boolean;
  hookTrackedCount: number;
  onToggleLedgerHook: (enabled: boolean) => void;
  onChangeSettings: (next: AppSettings) => void;
  onStopAll: () => void;
  onRestartDaemon: () => void;
  onClose: () => void;
}) {
  const [section, setSection] = useState<SettingsSectionId>('general');
  const isRex = (settings.terminalBackend ?? 'daemon') === 'rex';

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [onClose]);

  const navItems: { id: SettingsSectionId; label: string; icon: 'settings' | 'explorer' | 'agent' | 'terminal'; badge?: string }[] = [
    { id: 'general', label: 'General', icon: 'settings' },
    { id: 'appearance', label: 'Appearance', icon: 'explorer' },
    {
      id: 'agents',
      label: 'Agents',
      icon: 'agent',
      badge: hookTrackedCount > 0 ? String(hookTrackedCount) : undefined,
    },
    {
      id: 'backend',
      label: 'Backend',
      icon: 'terminal',
      badge: isRex ? 'Rex' : undefined,
    },
  ];

  return (
    <div
      className="modal-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        className="dialog-card settings-dialog"
        role="dialog"
        aria-modal="true"
        aria-label="Settings"
        onKeyDown={(e) => e.stopPropagation()}
      >
        <header className="dialog-head">
          <strong>Settings</strong>
          <span className="pill subtle">v{version}</span>
          <button className="icon-btn" aria-label="Close settings" onClick={onClose}>
            <Icon name="close" size={14} />
          </button>
        </header>

        <div className="settings-shell">
          <nav className="settings-nav" aria-label="Settings sections">
            {navItems.map((item) => (
              <button
                key={item.id}
                type="button"
                className={`settings-nav-item${section === item.id ? ' active' : ''}`}
                onClick={() => setSection(item.id)}
              >
                <Icon name={item.icon} size={14} />
                <span className="settings-nav-label">{item.label}</span>
                {item.badge && <span className="settings-nav-badge">{item.badge}</span>}
              </button>
            ))}
          </nav>

          <div className="settings-content">
            {section === 'general' && (
              <div className="settings-pane">
                <div className="settings-pane-head">
                  <h3>General</h3>
                  <p>Launch behavior, shell, and external file viewer.</p>
                </div>

                <div className="settings-card">
                  <div className="setting-item">
                    <div className="setting-copy">
                      <strong>Auto-start stopped shells</strong>
                      <small>Start any non-running lanes when Ronin opens</small>
                    </div>
                    <ToggleSwitch
                      checked={settings.autoStartLanes}
                      label="Auto-start stopped shells"
                      onChange={(autoStartLanes) =>
                        onChangeSettings({ ...settings, autoStartLanes })
                      }
                    />
                  </div>
                </div>

                <div className="settings-card">
                  <label className="setting-field">
                    <div className="setting-copy">
                      <strong>External editor / viewer</strong>
                      <small>Used when opening files externally (blank uses OS default)</small>
                    </div>
                    <input
                      value={settings.externalEditor ?? ''}
                      placeholder="OS default (e.g. omawrite, code, ghostty -e nvim)"
                      onChange={(e) =>
                        onChangeSettings({ ...settings, externalEditor: e.target.value })
                      }
                    />
                    <div className="chip-row">
                      {[
                        { label: 'OS default', value: '' },
                        { label: 'omawrite', value: 'omawrite' },
                        { label: 'code', value: 'code' },
                        { label: 'ghostty -e nvim', value: 'ghostty -e nvim' },
                      ].map((preset) => (
                        <button
                          key={preset.label}
                          type="button"
                          className={`chip${(settings.externalEditor ?? '') === preset.value ? ' active' : ''}`}
                          onClick={() =>
                            onChangeSettings({ ...settings, externalEditor: preset.value })
                          }
                        >
                          {preset.label}
                        </button>
                      ))}
                    </div>
                  </label>

                  <label className="setting-field">
                    <div className="setting-copy">
                      <strong>Default shell</strong>
                      <small>Leave blank to use {defaultShell}</small>
                    </div>
                    <input
                      value={settings.shell}
                      placeholder={defaultShell}
                      onChange={(e) => onChangeSettings({ ...settings, shell: e.target.value })}
                    />
                  </label>
                </div>
              </div>
            )}

            {section === 'appearance' && (
              <div className="settings-pane">
                <div className="settings-pane-head">
                  <h3>Appearance</h3>
                  <p>Terminal typography, selection contrast, and Omarchy theme sync.</p>
                </div>

                <div className="settings-card">
                  <div className="setting-item">
                    <div className="setting-copy">
                      <strong>Font size</strong>
                      <small>Default for all panes (zoom individual panes with Ctrl+/−)</small>
                    </div>
                    <div className="stepper">
                      <button
                        type="button"
                        onClick={() =>
                          onChangeSettings({
                            ...settings,
                            fontSize: Math.max(9, settings.fontSize - 1),
                          })
                        }
                      >
                        −
                      </button>
                      <span>{settings.fontSize}px</span>
                      <button
                        type="button"
                        onClick={() =>
                          onChangeSettings({
                            ...settings,
                            fontSize: Math.min(24, settings.fontSize + 1),
                          })
                        }
                      >
                        +
                      </button>
                    </div>
                  </div>

                  <div className="setting-item">
                    <div className="setting-copy">
                      <strong>Selection highlight</strong>
                      <small>Solid matches Ghostty’s high-contrast highlight</small>
                    </div>
                    <div className="segmented">
                      <button
                        type="button"
                        className={settings.selectionStyle === 'solid' ? 'active' : ''}
                        onClick={() => onChangeSettings({ ...settings, selectionStyle: 'solid' })}
                      >
                        Solid
                      </button>
                      <button
                        type="button"
                        className={settings.selectionStyle === 'theme' ? 'active' : ''}
                        onClick={() => onChangeSettings({ ...settings, selectionStyle: 'theme' })}
                      >
                        Translucent
                      </button>
                    </div>
                  </div>

                  <div className="setting-item">
                    <div className="setting-copy">
                      <strong>Blinking cursor</strong>
                      <small>Off keeps idle GPU/CPU usage near zero</small>
                    </div>
                    <ToggleSwitch
                      checked={Boolean(settings.cursorBlink)}
                      label="Blinking cursor"
                      onChange={(cursorBlink) => onChangeSettings({ ...settings, cursorBlink })}
                    />
                  </div>

                  <label className="setting-field">
                    <div className="setting-copy">
                      <strong>Font family</strong>
                    </div>
                    <input
                      value={settings.fontFamily}
                      onChange={(e) =>
                        onChangeSettings({ ...settings, fontFamily: e.target.value })
                      }
                    />
                  </label>
                </div>

                <div className="theme-card">
                  <div className="theme-meta">
                    <span>Live Theme</span>
                    <code>{theme.source}</code>
                  </div>
                  <div className="swatch-row">
                    {[
                      theme.background,
                      theme.surface,
                      theme.foreground,
                      theme.accent,
                      ...theme.ansi.slice(1, 7),
                    ].map((c, idx) => (
                      <span key={idx} className="swatch" style={{ background: c }} title={c} />
                    ))}
                  </div>
                </div>
              </div>
            )}

            {section === 'agents' && (
              <div className="settings-pane">
                <div className="settings-pane-head">
                  <h3>Agents</h3>
                  <p>Install the local agent-status helper and add hooks to each client you use. Existing settings are backed up.</p>
                </div>

                <AgentHookSetup count={hookTrackedCount} />

                <div className="settings-card">
                  <div className="setting-item">
                    <div className="setting-copy">
                      <strong>Auto-inject status into Ledger</strong>
                      <small>
                        Shares status on Ledger’s Antigravity turns. Sidebar updates work independently.
                      </small>
                    </div>
                    <ToggleSwitch
                      checked={ledgerHookEnabled}
                      label="Auto-inject status into Ledger"
                      onChange={onToggleLedgerHook}
                    />
                  </div>
                </div>

                <div className="settings-hint">
                  <span>CLI toggle & inspect:</span>
                  <code>agent-status</code>
                  <code>agent-status ledger on|off</code>
                </div>
              </div>
            )}

            {section === 'backend' && (
              <div className="settings-pane">
                <div className="settings-pane-head">
                  <h3>Backend</h3>
                  <p>Persistent terminal host that keeps shells alive across restarts.</p>
                </div>

                <div className="settings-card">
                  <div className="setting-item">
                    <div className="setting-copy">
                      <strong>Session provider</strong>
                      <small>
                        {isRex
                          ? 'Local Rex server — syncs with Rex Mac & iOS'
                          : 'Built-in detached Rust daemon'}
                      </small>
                    </div>
                    <div className="segmented">
                      <button
                        type="button"
                        className={!isRex ? 'active' : ''}
                        onClick={() =>
                          onChangeSettings({ ...settings, terminalBackend: 'daemon' })
                        }
                      >
                        Ronin Daemon
                      </button>
                      <button
                        type="button"
                        className={isRex ? 'active' : ''}
                        onClick={() => onChangeSettings({ ...settings, terminalBackend: 'rex' })}
                      >
                        Rex Server
                      </button>
                    </div>
                  </div>
                </div>

                <div className="daemon-stats">
                  <div>
                    <span>Status</span>
                    <strong className={daemon.connected ? 'ok-text' : 'warn-text'}>
                      {daemon.connected ? 'Connected' : 'Disconnected'}
                    </strong>
                  </div>
                  {isRex ? (
                    <div>
                      <span>Rex Socket</span>
                      <code title={daemon.runtimeDir}>{daemon.runtimeDir || '—'}</code>
                    </div>
                  ) : (
                    <div>
                      <span>Daemon PID</span>
                      <code>{daemon.pid ?? '—'}</code>
                    </div>
                  )}
                  <div>
                    <span>Running</span>
                    <strong>{runningCount}</strong>
                  </div>
                </div>

                <div className="daemon-actions">
                  <button type="button" onClick={onStopAll} disabled={runningCount === 0}>
                    Stop all terminals
                  </button>
                  <button
                    type="button"
                    className={isRex ? '' : 'btn-danger'}
                    onClick={onRestartDaemon}
                  >
                    {isRex ? 'Reconnect to Rex' : 'Restart daemon'}
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

export function ConfirmModal({
  title,
  message,
  confirmLabel,
  danger,
  onConfirm,
  onClose,
}: {
  title: string;
  message: string;
  confirmLabel: string;
  danger?: boolean;
  onConfirm: () => void;
  onClose: () => void;
}) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [onClose]);

  return (
    <div
      className="modal-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="dialog-card compact" role="alertdialog" aria-modal="true" onKeyDown={(e) => e.stopPropagation()}>
        <header className="dialog-head">
          <strong>{title}</strong>
          <button className="icon-btn" onClick={onClose}>
            <Icon name="close" size={14} />
          </button>
        </header>
        <div className="dialog-body">
          <p className="confirm-text">{message}</p>
        </div>
        <footer className="dialog-foot">
          <button onClick={onClose}>Cancel</button>
          <button
            autoFocus
            className={danger ? 'btn-danger' : 'btn-accent'}
            onClick={() => {
              onConfirm();
              onClose();
            }}
          >
            {confirmLabel}
          </button>
        </footer>
      </div>
    </div>
  );
}
