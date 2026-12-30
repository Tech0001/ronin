"""Bundled by Ronin. Read only unless a specific client is selected for install."""
import json
import os
from pathlib import Path
import shlex
import sys
import tempfile

COMMON = ("SessionStart", "UserPromptSubmit", "PreToolUse", "PermissionRequest",
          "PostToolUse", "Stop", "SessionEnd")
EVENTS = {
    "codex": COMMON + ("Interrupt",),
    "claude": COMMON + ("PostToolUseFailure", "StopFailure"),
    "agy": ("PreInvocation", "PreToolUse", "Stop"),
}


def replace(path, data, mode):
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as f:
        try:
            f.write(data)
            f.flush()
            os.fchmod(f.fileno(), mode)
            os.replace(f.name, path)
        finally:
            Path(f.name).unlink(missing_ok=True)


def read(path):
    if path.is_symlink():
        raise ValueError(f"Refusing to replace a symlink at {path}")
    return path.read_bytes() if path.exists() else None


def merge(config, tool, helper):
    # Antigravity groups hooks by provider. Leave Orrery's provider intact.
    hooks = config.setdefault("ronin" if tool == "agy" else "hooks", {})
    if not isinstance(hooks, dict):
        raise ValueError("Expected a hook configuration object")
    python = "/usr/bin/python3" if sys.platform == "darwin" else sys.executable
    matches = 0
    for event in EVENTS[tool]:
        groups = hooks.setdefault(event, [])
        if not isinstance(groups, list) or not all(isinstance(g, dict) for g in groups):
            raise ValueError(f"Invalid {event} configuration")
        args = [str(helper), "hook", tool, event]
        cmd = shlex.join([python, "-I", *args])
        handler = {"type": "command", "command": cmd, "timeout": 3}
        simple = tool == "agy" and event != "PreToolUse"
        # Recognize earlier manual installations without removing other handlers.
        found = False
        for group in groups:
            items = [group] if simple else group.get("hooks")
            if not isinstance(items, list) or not all(isinstance(h, dict) for h in items):
                raise ValueError(f"Invalid {event} handlers")
            for item in items:
                if item.get("type") != "command":
                    continue
                if item.get("command") in (cmd, shlex.join(args), " ".join(["agent-status", *args[1:]]),
                                           " ".join(["~/.local/bin/agent-status", *args[1:]])):
                    item["command"] = cmd
                    matches += 1
                    found = True
        if not found:
            group = {"hooks": [handler]}
            if tool == "agy":
                group["matcher"] = ""
            groups.append(handler if simple else group)
    return matches


def configure(home, tool, source, install=False):
    helper = home / ".local/bin/agent-status"
    config_path = {
        "codex": Path(os.environ.get("CODEX_HOME") or home / ".codex") / "hooks.json",
        "claude": Path(os.environ.get("CLAUDE_CONFIG_DIR") or home / ".claude") / "settings.json",
        "agy": home / ".gemini/config/hooks.json",
    }[tool]
    old = read(config_path)
    config = json.loads(old if old is not None else b"{}")
    if not isinstance(config, dict):
        raise ValueError(f"Expected a JSON object in {config_path}")
    before = json.dumps(config)
    matches = merge(config, tool, helper)
    changed = before != json.dumps(config)
    script = read(helper)
    needs_helper = script != source or not os.access(helper, os.X_OK)
    if not install:
        return "missing" if not matches else (
            "repair" if changed or needs_helper else "installed")
    if needs_helper:
        if script is not None and b"Ground-truth agent lifecycle status tracker for Ronin" not in script:
            raise ValueError(f"Unrecognized helper at {helper}. Move it before installing.")
        replace(helper, source, 0o700)
    if changed:
        if read(config_path) != old:
            raise ValueError("Configuration changed during setup. Retry installation.")
        if old is not None:
            with tempfile.NamedTemporaryFile(dir=config_path.parent, delete=False,
                                             prefix=config_path.name + ".before-ronin-") as backup:
                backup.write(old)
        replace(config_path, (json.dumps(config, indent=2) + "\n").encode(), 0o600)
    return "installed"


def main():
    if sys.platform not in ("darwin", "linux") or sys.version_info < (3, 8):
        raise ValueError("Requires macOS or Linux and Python 3.8+")
    selected = sys.argv[1] if len(sys.argv) > 1 else ""
    if selected and selected not in EVENTS:
        raise ValueError("Choose codex, claude or agy")
    source = (Path(__file__).with_name("agent-status").read_bytes()
              if "__file__" in globals() else sys.stdin.buffer.read())
    if not source.startswith(b"#!/usr/bin/env python3"):
        raise ValueError("Missing bundled agent-status")
    result = {}
    for tool in EVENTS:
        try:
            result[tool] = configure(Path.home(), tool, source, tool == selected)
        except (OSError, ValueError) as exc:
            result[tool] = str(exc)
    print(json.dumps(result))


if __name__ == "__main__":
    main()
