use std::sync::atomic::{AtomicBool, Ordering};

use tauri::{
    menu::{Menu, MenuItem, PredefinedMenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    App, AppHandle, Emitter, Manager, WindowEvent,
};

use crate::commands::reveal_main_window;

pub const TRAY_MENU_EVENT: &str = "crablink:tray-menu";
pub const CLOSE_REQUESTED_EVENT: &str = "crablink:close-requested";

pub const TRAY_MENU_SHOW: &str = "tray-show";
pub const TRAY_MENU_QUICK_SEARCH: &str = "tray-quick-search";
pub const TRAY_MENU_CHECK_UPDATE: &str = "tray-check-update";
pub const TRAY_MENU_ABOUT: &str = "tray-about";
pub const TRAY_MENU_QUIT: &str = "tray-quit";

#[derive(Default)]
pub struct AppLifecycle {
    quitting: AtomicBool,
}

impl AppLifecycle {
    pub fn is_quitting(&self) -> bool {
        self.quitting.load(Ordering::SeqCst)
    }

    pub fn request_quit(&self) {
        self.quitting.store(true, Ordering::SeqCst);
    }
}

pub fn request_app_quit<R: tauri::Runtime>(app: &AppHandle<R>) {
    app.state::<AppLifecycle>().request_quit();
    app.exit(0);
}

#[tauri::command]
pub fn hide_main_window_to_tray(app: AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        if let Err(error) = window.hide() {
            tracing::warn!(%error, "failed to hide main window to tray");
        }
    }
}

#[tauri::command]
pub fn quit_app(app: AppHandle) {
    request_app_quit(&app);
}

pub fn setup_tray(app: &App) -> tauri::Result<()> {
    let show = MenuItem::with_id(app, TRAY_MENU_SHOW, "显示主窗口", true, None::<&str>)?;
    let quick_search = MenuItem::with_id(app, TRAY_MENU_QUICK_SEARCH, "快速搜索连接", true, None::<&str>)?;
    let check_update = MenuItem::with_id(app, TRAY_MENU_CHECK_UPDATE, "检查更新", true, None::<&str>)?;
    let about = MenuItem::with_id(app, TRAY_MENU_ABOUT, "关于 CrabLink", true, None::<&str>)?;
    let separator = PredefinedMenuItem::separator(app)?;
    let quit = MenuItem::with_id(app, TRAY_MENU_QUIT, "退出", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&show, &quick_search, &check_update, &about, &separator, &quit])?;

    let mut builder = TrayIconBuilder::with_id("crablink-tray")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .tooltip("CrabLink")
        .on_menu_event(|app, event| match event.id.as_ref() {
            TRAY_MENU_SHOW => reveal_main_window(app),
            TRAY_MENU_QUICK_SEARCH => {
                let handle = app.clone();
                let _ = app.run_on_main_thread(move || {
                    if let Err(error) = crate::quick_search::show_quick_search_window(&handle) {
                        tracing::warn!(%error, "failed to open quick search from tray");
                    }
                });
            }
            TRAY_MENU_CHECK_UPDATE => {
                reveal_main_window(app);
                let _ = app.emit(TRAY_MENU_EVENT, "check-update");
            }
            TRAY_MENU_ABOUT => {
                reveal_main_window(app);
                let _ = app.emit(TRAY_MENU_EVENT, "about");
            }
            TRAY_MENU_QUIT => request_app_quit(app),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                reveal_main_window(tray.app_handle());
            }
        });

    if let Some(icon) = app.default_window_icon() {
        builder = builder.icon(icon.clone());
    }

    builder.build(app)?;
    Ok(())
}

pub fn install_main_window_close_guard(app: &App) {
    if let Some(main) = app.get_webview_window("main") {
        let handle = app.handle().clone();
        main.on_window_event(move |event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                if handle.state::<AppLifecycle>().is_quitting() {
                    return;
                }
                api.prevent_close();
                reveal_main_window(&handle);
                let _ = handle.emit(CLOSE_REQUESTED_EVENT, ());
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lifecycle_tracks_quit_requests() {
        let lifecycle = AppLifecycle::default();
        assert!(!lifecycle.is_quitting());
        lifecycle.request_quit();
        assert!(lifecycle.is_quitting());
    }
}
