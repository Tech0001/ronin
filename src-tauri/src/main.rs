// Prevents additional console window on Windows in release.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    // WebKitGTK's DMA-BUF + accelerated compositing path triggers GDK Wayland Error 71
    // (Protocol error) or heavy full-window SHM readbacks on NVIDIA + Wayland compositors
    // (e.g. Hyprland). Disable DMA-BUF and compositing mode on Wayland + NVIDIA so
    // WebKitGTK uses fast partial dirty-rect Cairo painting unless the user overrides it.
    #[cfg(target_os = "linux")]
    if std::env::var_os("WAYLAND_DISPLAY").is_some()
        && (std::path::Path::new("/dev/nvidia0").exists()
            || std::path::Path::new("/proc/driver/nvidia/version").exists())
    {
        if std::env::var_os("WEBKIT_DISABLE_DMABUF_RENDERER").is_none() {
            std::env::set_var("WEBKIT_DISABLE_DMABUF_RENDERER", "1");
        }
        if std::env::var_os("WEBKIT_DISABLE_COMPOSITING_MODE").is_none() {
            std::env::set_var("WEBKIT_DISABLE_COMPOSITING_MODE", "1");
        }
    }

    ronin_lib::run();
}
