use std::{
    path::{Path, PathBuf},
    str::FromStr,
    sync::Mutex,
    time::{Duration, Instant},
};

use serde::{Deserialize, Serialize};
use tauri::{App, AppHandle, Emitter, Manager, PhysicalPosition, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, Modifiers, Shortcut, ShortcutState};

use crate::commands::reveal_main_window;

pub const QUICK_SEARCH_WINDOW_LABEL: &str = "quick-search";
pub const QUICK_SEARCH_WINDOW_WIDTH: f64 = 680.0;
pub const QUICK_SEARCH_WINDOW_HEIGHT: f64 = 460.0;

const CONFIG_FILE_NAME: &str = "quick-search-shortcut.json";
const ACTIVATED_EVENT: &str = "quick-search:shown";
pub const OPEN_MAIN_CONNECTION_EVENT: &str = "crablink:open-main-connection";

#[derive(Debug, Default, Serialize, Deserialize)]
struct ShortcutConfigFile {
    shortcut: Option<String>,
}

struct StoredShortcut {
    raw: String,
    parsed: Shortcut,
}

/// 记录最近一次呼出时间：刚显示窗口后的短宽限期内忽略 Focused(false)，
/// 避免 Windows 前台锁导致 setFocus 未及时生效时窗口一闪即隐。
pub struct QuickSearchShownAt(pub Mutex<Instant>);

impl Default for QuickSearchShownAt {
    fn default() -> Self {
        Self(Mutex::new(Instant::now() - Duration::from_secs(60)))
    }
}

impl QuickSearchShownAt {
    fn touch(&self) {
        if let Ok(mut slot) = self.0.lock() {
            *slot = Instant::now();
        }
    }

    fn within_grace_period(&self) -> bool {
        self.0.lock().map(|slot| slot.elapsed() < Duration::from_millis(700)).unwrap_or(false)
    }
}

pub struct QuickSearchShortcutState {
    config_path: PathBuf,
    current: Mutex<Option<StoredShortcut>>,
}

impl QuickSearchShortcutState {
    pub fn load(config_dir: &Path) -> Self {
        let config_path = config_dir.join(CONFIG_FILE_NAME);
        let saved = std::fs::read_to_string(&config_path)
            .ok()
            .and_then(|raw| serde_json::from_str::<ShortcutConfigFile>(&raw).ok())
            .and_then(|file| file.shortcut)
            .and_then(|value| validate_shortcut(&value).ok());
        Self {
            config_path,
            current: Mutex::new(saved.map(|(raw, parsed)| StoredShortcut { raw, parsed })),
        }
    }

    fn get_raw(&self) -> Option<String> {
        self.current.lock().ok().and_then(|slot| slot.as_ref().map(|item| item.raw.clone()))
    }
}

/// 校验并解析全局快捷键字符串；空字符串代表禁用，由调用方在调用前过滤。
pub fn validate_shortcut(input: &str) -> Result<(String, Shortcut), String> {
    let trimmed = input.trim();
    if trimmed.is_empty() {
        return Err("快捷键为空".into());
    }
    if trimmed.chars().count() > 64 {
        return Err("快捷键长度不能超过 64 个字符".into());
    }
    let parsed = Shortcut::from_str(trimmed).map_err(|error| format!("无法识别的快捷键：{error}"))?;
    let required_mods = Modifiers::CONTROL | Modifiers::ALT | Modifiers::SUPER;
    if !parsed.mods.intersects(required_mods) {
        return Err("全局快捷键需包含 Ctrl、Alt 或 Win 修饰键，避免日常输入时误触发".into());
    }
    let alt_m = Shortcut::from_str("alt+m").expect("static alt+m shortcut must parse");
    if parsed == alt_m {
        return Err("Alt+M 已用于唤起主窗口，请改用其他组合".into());
    }
    Ok((trimmed.to_string(), parsed))
}

fn register_shortcut_handler(app: &AppHandle, shortcut: Shortcut) -> Result<(), String> {
    app.global_shortcut()
        .on_shortcut(shortcut, |handle, _shortcut, event| {
            if event.state() == ShortcutState::Pressed {
                toggle_quick_search_window_on_main(handle);
            }
        })
        .map_err(|error| format!("快捷键注册失败（可能已被其他程序占用）：{error}"))
}

fn unregister_shortcut(app: &AppHandle, shortcut: Shortcut) {
    if let Err(error) = app.global_shortcut().unregister(shortcut) {
        tracing::debug!(%error, "quick search shortcut was already unregistered");
    }
}

pub fn setup_quick_search_shortcut(app: &App, state: QuickSearchShortcutState) {
    app.manage(QuickSearchShownAt::default());
    let handle = app.handle().clone();
    if let Ok(slot) = state.current.lock()
        && let Some(stored) = slot.as_ref()
        && let Err(error) = register_shortcut_handler(&handle, stored.parsed)
    {
        tracing::warn!(%error, shortcut = %stored.raw, "failed to restore saved quick search shortcut");
    }
    app.manage(state);
}

#[tauri::command]
pub fn get_quick_search_shortcut(state: tauri::State<'_, QuickSearchShortcutState>) -> Option<String> {
    state.get_raw()
}

#[tauri::command]
pub fn set_quick_search_shortcut(
    app: AppHandle,
    state: tauri::State<'_, QuickSearchShortcutState>,
    shortcut: Option<String>,
) -> Result<Option<String>, String> {
    let next_input = shortcut.map(|value| value.trim().to_string()).filter(|value| !value.is_empty());
    let next_parsed = match next_input.as_deref() {
        Some(value) => Some(validate_shortcut(value)?),
        None => None,
    };

    let mut guard = state.current.lock().map_err(|_| "快捷键状态锁不可用".to_string())?;
    let previous = guard.take();

    // 新旧快捷键一致：仅确保持久化与内存同步，不重复注册。
    if let (Some(old), Some((new_raw, new_hotkey))) = (&previous, &next_parsed)
        && old.parsed == *new_hotkey
    {
        let normalized = new_raw.clone();
        write_shortcut_file(&state.config_path, Some(normalized.clone()))?;
        *guard = Some(StoredShortcut { raw: normalized.clone(), parsed: *new_hotkey });
        return Ok(Some(normalized));
    }

    if let Some(old) = &previous {
        unregister_shortcut(&app, old.parsed);
    }

    if let Some((new_raw, new_hotkey)) = &next_parsed {
        if let Err(error) = register_shortcut_handler(&app, *new_hotkey) {
            // 注册失败时回滚旧快捷键，保持修改前行为。
            if let Some(old) = &previous {
                let _ = register_shortcut_handler(&app, old.parsed);
            }
            *guard = previous;
            return Err(error);
        }
        if let Err(error) = write_shortcut_file(&state.config_path, Some(new_raw.clone())) {
            unregister_shortcut(&app, *new_hotkey);
            if let Some(old) = &previous {
                let _ = register_shortcut_handler(&app, old.parsed);
            }
            *guard = previous;
            return Err(error);
        }
        *guard = Some(StoredShortcut { raw: new_raw.clone(), parsed: *new_hotkey });
        return Ok(Some(new_raw.clone()));
    }

    if let Err(error) = write_shortcut_file(&state.config_path, None) {
        if let Some(old) = &previous {
            let _ = register_shortcut_handler(&app, old.parsed);
        }
        *guard = previous;
        return Err(error);
    }
    Ok(None)
}

fn write_shortcut_file(path: &Path, shortcut: Option<String>) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|error| format!("无法创建配置目录：{error}"))?;
    }
    let json = serde_json::to_string_pretty(&ShortcutConfigFile { shortcut })
        .map_err(|error| format!("无法序列化快捷键配置：{error}"))?;
    std::fs::write(path, json).map_err(|error| format!("无法保存快捷键配置：{error}"))
}

pub fn toggle_quick_search_window_on_main(app: &AppHandle) {
    let handle = app.clone();
    if let Err(error) = app.run_on_main_thread(move || {
        if let Err(toggle_error) = toggle_quick_search_window(&handle) {
            tracing::warn!(%toggle_error, "failed to toggle quick search window");
        }
    }) {
        tracing::warn!(%error, "failed to dispatch quick search toggle to main thread");
    }
}

pub fn toggle_quick_search_window(app: &AppHandle) -> Result<(), String> {
    if let Some(window) = app.get_webview_window(QUICK_SEARCH_WINDOW_LABEL)
        && window.is_visible().map_err(|error| error.to_string())?
    {
        window.hide().map_err(|error| error.to_string())?;
        return Ok(());
    }
    show_quick_search_window(app)
}

pub fn show_quick_search_window(app: &AppHandle) -> Result<(), String> {
    if let Some(state) = app.try_state::<QuickSearchShownAt>() {
        state.touch();
    }
    if let Some(window) = app.get_webview_window(QUICK_SEARCH_WINDOW_LABEL) {
        place_quick_search_window(&window);
        let _ = window.set_always_on_top(true);
        window.show().map_err(|error| error.to_string())?;
        if window.is_minimized().unwrap_or(false) {
            let _ = window.unminimize();
        }
        window.set_focus().map_err(|error| error.to_string())?;
        let _ = window.emit(ACTIVATED_EVENT, ());
        return Ok(());
    }

    let builder = WebviewWindowBuilder::new(
        app,
        QUICK_SEARCH_WINDOW_LABEL,
        WebviewUrl::App("index.html?quickSearch=1".into()),
    )
    .title("快速连接 - CrabLink")
    .inner_size(QUICK_SEARCH_WINDOW_WIDTH, QUICK_SEARCH_WINDOW_HEIGHT)
    .min_inner_size(QUICK_SEARCH_WINDOW_WIDTH, QUICK_SEARCH_WINDOW_HEIGHT)
    .max_inner_size(QUICK_SEARCH_WINDOW_WIDTH, QUICK_SEARCH_WINDOW_HEIGHT)
    .decorations(false)
    .resizable(false)
    .maximizable(false)
    .minimizable(false)
    .closable(false)
    .always_on_top(true)
    .skip_taskbar(true)
    .shadow(true)
    .visible(false);
    let window = builder.build().map_err(|error| error.to_string())?;
    place_quick_search_window(&window);

    let watched = window.clone();
    window.on_window_event(move |event| match event {
        // 点击小窗外部或切走窗口时自动收起；刚显示宽限期内不隐藏，避免前台焦点抖动误收起。
        WindowEvent::Focused(false) => {
            let in_grace = watched
                .app_handle()
                .try_state::<QuickSearchShownAt>()
                .map(|state| state.within_grace_period())
                .unwrap_or(false);
            if !in_grace {
                let _ = watched.hide();
            }
        }
        WindowEvent::CloseRequested { api, .. } => {
            api.prevent_close();
            let _ = watched.hide();
        }
        _ => {}
    });
    Ok(())
}

fn compute_quick_search_position<R: tauri::Runtime>(app: &tauri::AppHandle<R>) -> Option<(i32, i32)> {
    let cursor = app.cursor_position().ok();
    let monitors = app.available_monitors().ok()?;
    let monitor = cursor
        .as_ref()
        .and_then(|point| {
            monitors.iter().find(|m| {
                let pos = m.position();
                let size = m.size();
                point.x >= pos.x as f64
                    && point.x < (pos.x + size.width as i32) as f64
                    && point.y >= pos.y as f64
                    && point.y < (pos.y + size.height as i32) as f64
            })
        })
        .cloned()
        .or_else(|| app.primary_monitor().ok().flatten())
        .or_else(|| monitors.into_iter().next())?;
    let area = monitor.work_area();
    let scale = monitor.scale_factor();
    let phys_w = QUICK_SEARCH_WINDOW_WIDTH * scale;
    let phys_h = QUICK_SEARCH_WINDOW_HEIGHT * scale;
    let x = area.position.x as f64 + ((area.size.width as f64 - phys_w).max(0.0) / 2.0);
    let y = area.position.y as f64 + ((area.size.height as f64 - phys_h).max(0.0) * 0.32);
    Some((x.round() as i32, y.round() as i32))
}

fn place_quick_search_window<R: tauri::Runtime>(window: &WebviewWindow<R>) {
    let app = window.app_handle();
    if let Some((x, y)) = compute_quick_search_position(app) {
        let _ = window.set_position(PhysicalPosition::new(x, y));
    } else {
        let _ = window.center();
    }
}

#[tauri::command]
pub fn notify_quick_search_shown(app: AppHandle) {
    if let Some(state) = app.try_state::<QuickSearchShownAt>() {
        state.touch();
    }
}

#[tauri::command]
pub async fn open_quick_search_window(app: AppHandle) -> Result<(), String> {
    let handle = app.clone();
    app.run_on_main_thread(move || {
        if let Err(error) = show_quick_search_window(&handle) {
            tracing::warn!(%error, "failed to open quick search window");
        }
    })
    .map_err(|error| error.to_string())?;
    Ok(())
}

#[tauri::command]
pub async fn open_connection_in_main_window(app: AppHandle, id: String) -> Result<(), String> {
    let handle = app.clone();
    app.run_on_main_thread(move || {
        reveal_main_window(&handle);
        let _ = handle.emit(OPEN_MAIN_CONNECTION_EVENT, id);
    })
    .map_err(|error| error.to_string())?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use tauri_plugin_global_shortcut::Code;

    #[test]
    fn shortcut_validation_accepts_combos_and_rejects_bare_or_reserved_keys() {
        let (raw, hotkey) = validate_shortcut("  Ctrl+Space ").unwrap();
        assert_eq!(raw, "Ctrl+Space");
        assert_eq!(hotkey.key, Code::Space);
        assert!(hotkey.mods.contains(Modifiers::CONTROL));

        assert!(validate_shortcut("Alt+`").is_ok());
        assert!(validate_shortcut("Control+Shift+KeyK").is_ok());
        assert!(validate_shortcut("K").is_err());
        assert!(validate_shortcut("Shift+A").is_err());
        assert!(validate_shortcut("Alt+M").is_err());
        assert!(validate_shortcut("alt+m").is_err());
        assert!(validate_shortcut("NotAKey+Ctrl").is_err());
    }

    #[test]
    fn shortcut_file_roundtrips_and_defaults_to_unset() {
        let dir = tempfile::tempdir().unwrap();
        let loaded = QuickSearchShortcutState::load(dir.path());
        assert_eq!(loaded.get_raw(), None);
        assert!(loaded.current.lock().unwrap().is_none());

        write_shortcut_file(&dir.path().join(CONFIG_FILE_NAME), Some("Ctrl+Space".into())).unwrap();
        let reloaded = QuickSearchShortcutState::load(dir.path());
        assert_eq!(reloaded.get_raw(), Some("Ctrl+Space".to_string()));

        // 损坏或非法的配置不会启用任何全局快捷键
        write_shortcut_file(&dir.path().join(CONFIG_FILE_NAME), Some("Alt+M".into())).unwrap();
        let invalid = QuickSearchShortcutState::load(dir.path());
        assert_eq!(invalid.get_raw(), None);
    }
}
