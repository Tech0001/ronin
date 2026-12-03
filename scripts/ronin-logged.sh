#!/bin/sh
# Diagnostic Ronin launcher: sends Ronin's stdout/stderr (GDK, Wayland, WebKit,
# Rust panic messages) to the user journal and records how the process ended.
#
#   journalctl --user -t ronin -t ronin-launch
#
# exit=0      the window was asked to close
# exit=1      GDK/GTK exited on its own (usually a Wayland connection/protocol error)
# exit=128+N  killed by signal N (137 = SIGKILL, 143 = SIGTERM, 129 = SIGHUP)
bin="${RONIN_BIN:-$HOME/.local/bin/ronin}"
note() { printf '%s\n' "$*" | systemd-cat -t ronin-launch; }

note "start wrapper=$$ bin=$bin built=$(stat -c %y "$bin" 2>/dev/null | cut -c1-19)"
systemd-cat -t ronin "$bin" "$@" &
child=$!
note "ronin pid=$child"
wait "$child"
code=$?
note "exit=$code pid=$child"
exit "$code"
