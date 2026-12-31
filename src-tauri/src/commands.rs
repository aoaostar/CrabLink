use std::{
    future::Future,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::Duration,
};

use serde::{Deserialize, Serialize};
use tauri::{
    AppHandle, Emitter, Manager, PhysicalPosition, PhysicalSize, RunEvent, State, WebviewUrl, WebviewWindow,
    WebviewWindowBuilder, WindowEvent,
};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, ShortcutState};

use zeroize::Zeroizing;

use crate::{
    credentials,
    models::{Connection, ConnectionInput},
    password_vault::PasswordVault,
    rdp::{LocalSession, RdpGateway},
    store::{PasswordUpdate, Store},
};

pub struct DesktopState {
    pub store: Store,
    pub rdp: RdpGateway,
    pub vault: PasswordVault,
}

/// Tracks the currently idle pre-warmed drag preview chip window label.
#[derive(Default)]
pub struct DragChipPool {
    label: Mutex<Option<String>>,
}

#[derive(Clone, Serialize)]
struct DragChipLabelPayload {
    label: String,
    text: String,
}

#[derive(Debug, Serialize)]
pub struct CommandError {
    message: String,
}

impl CommandError {
    pub fn new(message: String) -> Self {
        Self { message }
    }

    pub fn message(&self) -> &str {
        &self.message
    }
}

impl From<String> for CommandError {
    fn from(message: String) -> Self {
        Self { message }
    }
}

pub(crate) type CommandResult<T> = Result<T, CommandError>;

#[tauri::command]
pub fn get_app_version() -> String {
    env!("CARGO_PKG_VERSION").to_string()
}

/// 轻量存活探测：仅验证后端命令通道可用，不触碰数据库与网络。
#[tauri::command]
pub fn health_check() -> &'static str {
    "ok"
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectivityResult {
    pub reachable: bool,
    pub latency_ms: Option<f64>,
    pub error: Option<String>,
}

/// 仅做 TCP 连接探测（5 秒超时），不发起 RDP 握手；不可达属于正常探测结果而非命令错误。
#[tauri::command]
pub async fn test_connection_connectivity(host: String, port: u16) -> CommandResult<ConnectivityResult> {
    let host = host.trim();
    if host.is_empty()
        || host.len() > 253
        || host.chars().any(|c| c.is_whitespace() || c == '/' || c == '\\' || c == '\0')
        || port == 0
    {
        return Err(CommandError::new("主机地址或端口无效".into()));
    }
    let target = if host.contains(':') && !host.starts_with('[') {
        format!("[{host}]:{port}")
    } else {
        format!("{host}:{port}")
    };
    let started = std::time::Instant::now();
    let attempt = tokio::time::timeout(
        Duration::from_secs(5),
        tokio::net::TcpStream::connect(&target),
    )
    .await;
    Ok(match attempt {
        Ok(Ok(_stream)) => ConnectivityResult {
            reachable: true,
            latency_ms: Some(started.elapsed().as_secs_f64() * 1000.0),
            error: None,
        },
        Ok(Err(error)) => ConnectivityResult {
            reachable: false,
            latency_ms: None,
            error: Some(error.to_string()),
        },
        Err(_) => ConnectivityResult {
            reachable: false,
            latency_ms: None,
            error: Some("连接超时（5 秒）".into()),
        },
    })
}

#[tauri::command]
pub async fn list_connections(state: State<'_, DesktopState>) -> CommandResult<Vec<Connection>> {
    state.store.list().await.map_err(Into::into)
}

#[tauri::command]
pub async fn get_connection(
    state: State<'_, DesktopState>,
    id: String,
) -> CommandResult<Connection> {
    state
        .store
        .get(&id)
        .await
        .map_err(CommandError::from)?
        .ok_or_else(|| CommandError::new("RDP 连接不存在或已删除".into()))
}

pub(crate) async fn create_with_password(
    store: &Store,
    vault: &PasswordVault,
    input: ConnectionInput,
) -> Result<Connection, String> {
    input.validate()?;
    let ciphertext = input
        .password
        .as_deref()
        .map(|password| vault.encrypt(password))
        .transpose()?;
    store.create(&input, ciphertext.as_deref()).await
}

async fn update_with_password(
    store: &Store,
    vault: &PasswordVault,
    id: &str,
    input: ConnectionInput,
) -> Result<Connection, String> {
    input.validate()?;
    let password = if input.clear_password {
        PasswordUpdate::Clear
    } else if let Some(plaintext) = &input.password {
        PasswordUpdate::Set(vault.encrypt(plaintext)?)
    } else {
        PasswordUpdate::Keep
    };
    store.update(id, &input, password).await
}

async fn read_keyring_password(id: String) -> Result<Option<String>, String> {
    tokio::task::spawn_blocking(move || credentials::get(&id))
        .await
        .map_err(|error| format!("旧凭据读取任务失败: {error}"))?
}

async fn delete_keyring_password(id: String) -> Result<(), String> {
    tokio::task::spawn_blocking(move || credentials::delete(&id))
        .await
        .map_err(|error| format!("旧凭据清理任务失败: {error}"))?
}

async fn load_password(
    store: &Store,
    vault: &PasswordVault,
    id: &str,
) -> Result<Option<Zeroizing<String>>, String> {
    load_password_with_legacy(
        store,
        vault,
        id,
        read_keyring_password,
        delete_keyring_password,
    )
    .await
}

async fn load_password_with_legacy<G, GF, D, DF>(
    store: &Store,
    vault: &PasswordVault,
    id: &str,
    get_legacy: G,
    delete_legacy: D,
) -> Result<Option<Zeroizing<String>>, String>
where
    G: FnOnce(String) -> GF,
    GF: Future<Output = Result<Option<String>, String>>,
    D: FnOnce(String) -> DF,
    DF: Future<Output = Result<(), String>>,
{
    if let Some(ciphertext) = store.password_ciphertext(id).await? {
        return vault.decrypt(&ciphertext).map(Some);
    }

    // Lazy migration for connections created before passwords moved into SQLite.
    let Some(legacy) = get_legacy(id.to_owned()).await? else {
        return Ok(None);
    };
    let password = Zeroizing::new(legacy);
    let ciphertext = vault.encrypt(&password)?;
    store.set_password_ciphertext(id, Some(&ciphertext)).await?;

    if let Err(error) = delete_legacy(id.to_owned()).await {
        tracing::warn!(%error, connection_id = %id, "password migrated to SQLite but legacy keyring cleanup failed");
    }
    Ok(Some(password))
}

#[tauri::command]
pub async fn create_connection(
    state: State<'_, DesktopState>,
    input: ConnectionInput,
) -> CommandResult<Connection> {
    create_with_password(&state.store, &state.vault, input)
        .await
        .map_err(CommandError::from)
}

#[tauri::command]
pub async fn update_connection(
    state: State<'_, DesktopState>,
    id: String,
    input: ConnectionInput,
) -> CommandResult<Connection> {
    let clear_password = input.clear_password;
    let connection = update_with_password(&state.store, &state.vault, &id, input)
        .await
        .map_err(CommandError::from)?;
    if clear_password {
        let _ = tokio::task::spawn_blocking(move || credentials::delete(&id)).await;
    }
    Ok(connection)
}

#[tauri::command]
pub async fn get_connection_password(
    state: State<'_, DesktopState>,
    id: String,
) -> CommandResult<Option<String>> {
    load_password(&state.store, &state.vault, &id)
        .await
        .map(|password| password.map(|value| value.to_string()))
        .map_err(CommandError::from)
}

#[tauri::command]
pub async fn delete_connection(state: State<'_, DesktopState>, id: String) -> CommandResult<()> {
    if !state.store.delete(&id).await.map_err(CommandError::from)? {
        return Err(CommandError::new("连接不存在".into()));
    }
    state.rdp.stop_connection(&id);
    let legacy_id = id.clone();
    if let Err(error) = tokio::task::spawn_blocking(move || credentials::delete(&legacy_id)).await {
        tracing::warn!(%error, connection_id = %id, "legacy credential cleanup task failed");
    }
    Ok(())
}

#[tauri::command]
pub async fn prepare_rdp_session(
    state: State<'_, DesktopState>,
    id: String,
) -> CommandResult<LocalSession> {
    let connection = state
        .store
        .get(&id)
        .await
        .map_err(CommandError::from)?
        .ok_or_else(|| CommandError::new("RDP 连接不存在".into()))?;
    let password = load_password(&state.store, &state.vault, &id)
        .await
        .map_err(CommandError::from)?;
    state
        .rdp
        .prepare(connection, password)
        .map_err(CommandError::from)
}

#[tauri::command]
pub async fn attach_rdp_session(
    state: State<'_, DesktopState>,
    session_id: String,
) -> CommandResult<LocalSession> {
    if session_id.is_empty()
        || session_id.len() > 128
        || !session_id.chars().all(|c| c.is_ascii_alphanumeric())
    {
        return Err(CommandError::new("无效的会话标识".into()));
    }
    state
        .rdp
        .prepare_attach(&session_id)
        .map_err(CommandError::from)
}

#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn detach_rdp_session<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    id: String,
    session_id: Option<String>,
    x: Option<f64>,
    y: Option<f64>,
    width: Option<f64>,
    height: Option<f64>,
    tearoff: Option<bool>,
    session_host: Option<bool>,
) -> CommandResult<String> {
    const SESSION_HOST_WINDOW_LABEL: &str = "rdp-session-host";
    let state = app.state::<DesktopState>();
    let connection = state
        .store
        .get(&id)
        .await
        .map_err(CommandError::from)?
        .ok_or_else(|| CommandError::new("RDP 连接不存在或已删除".into()))?;
    let is_host = session_host.unwrap_or(false);
    let label = if is_host {
        SESSION_HOST_WINDOW_LABEL.to_string()
    } else {
        format!("rdp-{}", uuid::Uuid::new_v4().simple())
    };
    if is_host && let Some(existing) = app.get_webview_window(&label) {
        // Shared session host already exists: surface it instead of failing on duplicate label.
        let _ = existing.show();
        let _ = existing.unminimize();
        let _ = existing.set_focus();
        return Ok(label);
    }
    let mut target = format!("index.html?detached={id}");
    if let Some(session_id) = session_id.filter(|value| !value.is_empty()) {
        if session_id.len() > 128 || !session_id.chars().all(|c| c.is_ascii_alphanumeric()) {
            return Err(CommandError::new("无效的会话标识".into()));
        }
        target.push_str(&format!("&sessionId={session_id}"));
    }
    if tearoff.unwrap_or(false) {
        target.push_str("&tearoff=1");
    }
    if is_host {
        target.push_str("&sessionHost=1");
    }
    let url = WebviewUrl::App(target.into());
    let is_tearoff = tearoff.unwrap_or(false);
    // Tear-off previews are compact drag chips while held under the cursor; they
    // only expand to a full session window after the user drops them on the desktop.
    let (window_width, window_height) = if is_tearoff {
        (
            width.unwrap_or(380.0).clamp(360.0, 480.0),
            height.unwrap_or(100.0).clamp(96.0, 120.0),
        )
    } else {
        (width.unwrap_or(1280.0).clamp(640.0, 3840.0), height.unwrap_or(800.0).clamp(420.0, 2160.0))
    };
    let (min_width, min_height) = if is_tearoff { (360.0, 96.0) } else { (640.0, 420.0) };
    let window_title = if is_host {
        "远程会话 - CrabLink".to_string()
    } else {
        format!("{} - CrabLink", connection.name)
    };
    let mut window = WebviewWindowBuilder::new(&app, &label, url)
        .title(window_title)
        .inner_size(window_width, window_height)
        .min_inner_size(min_width, min_height)
        .focused(!is_tearoff)
        .decorations(false)
        .resizable(true)
        .maximizable(true)
        .minimizable(true)
        .closable(true)
        // Build hidden: the frontend reveals it once React and theme classes are
        // mounted, so no unpainted white window can flash at the OS default position.
        .visible(false);
    let explicit_physical_position = match (x, y) {
        (Some(x), Some(y)) if x.is_finite() && y.is_finite() => Some((x.round() as i32, y.round() as i32)),
        _ => None,
    };
    if let Some((px, py)) = explicit_physical_position {
        // Initial hidden placement (physical pixels, matching cursor-following setPosition).
        window = window.position(f64::from(px), f64::from(py));
    } else if let Some(main) = app.get_webview_window("main")
        && let (Ok(position), Ok(scale)) = (main.outer_position(), main.scale_factor())
        && scale > 0.0
    {
        window = window.position(
            position.x as f64 / scale + 32.0,
            position.y as f64 / scale + 32.0,
        );
    } else {
        window = window.center();
    }
    let built = window
        .build()
        .map_err(|error| CommandError::new(format!("无法创建独立 RDP 窗口: {error}")))?;
    if let Some((px, py)) = explicit_physical_position {
        let _ = built.set_position(PhysicalPosition::new(px, py));
    }

    // Safety net: never leave a detached window permanently invisible if frontend JS fails to boot.
    let fallback_window = built.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_secs(3)).await;
        if !fallback_window.is_visible().unwrap_or(true) {
            let _ = fallback_window.show();
            if !is_tearoff {
                let _ = fallback_window.set_focus();
            }
        }
    });
    Ok(label)
}

fn percent_encode_query(value: &str) -> String {
    let mut out = String::new();
    for byte in value.as_bytes() {
        match *byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => out.push(*byte as char),
            other => out.push_str(&format!("%{other:02X}")),
        }
    }
    out
}

/// A pool chip is only reusable while it is still an un-adopted lightweight card
/// (its URL still carries chipPool=1; adopting replaces it in history).
fn is_free_drag_chip<R: tauri::Runtime>(window: &WebviewWindow<R>) -> bool {
    window.url().map(|url| url.as_str().contains("chipPool=1")).unwrap_or(false)
}

fn build_drag_chip_window<R: tauri::Runtime>(app: &AppHandle<R>, initial_text: &str) -> Result<String, String> {
    let label = format!("rdp-chip-{}", uuid::Uuid::new_v4().simple());
    let target = format!("index.html?chipPool=1&chipLabel={}", percent_encode_query(initial_text));
    let chip = WebviewWindowBuilder::new(app, &label, WebviewUrl::App(target.into()))
        .title("会话拖动预览")
        .inner_size(360.0, 56.0)
        .min_inner_size(320.0, 56.0)
        .focused(false)
        .decorations(false)
        .resizable(true)
        .always_on_top(true)
        .skip_taskbar(true)
        .visible(false)
        .build()
        .map_err(|error| format!("无法创建拖拽预览小窗: {error}"))?;
    let _ = chip.set_ignore_cursor_events(true);
    Ok(label)
}

/// Returns (and optionally positions + reveals) the shared pre-warmed drag preview chip
/// in a single IPC round-trip, avoiding WebView2 cold-start latency during tab dragging.
#[tauri::command]
pub async fn acquire_drag_chip<R: tauri::Runtime>(
    app: AppHandle<R>,
    pool: State<'_, DragChipPool>,
    text: String,
    grab_x: f64,
    grab_y: f64,
    show: Option<bool>,
) -> CommandResult<String> {
    let text: String = text.chars().take(120).collect();
    let mut pool_slot = pool.label.lock().map_err(|_| CommandError::new("拖拽预览池状态异常".into()))?;
    let reusable = pool_slot.clone().filter(|label| {
        app.get_webview_window(label).map(|w| is_free_drag_chip(&w)).unwrap_or(false)
    });
    let label = match reusable {
        Some(label) => label,
        None => {
            let created = build_drag_chip_window(&app, &text).map_err(CommandError::new)?;
            *pool_slot = Some(created.clone());
            created
        }
    };
    drop(pool_slot);

    let chip = app.get_webview_window(&label).ok_or_else(|| CommandError::new("拖拽预览窗口不可用".into()))?;
    // Broadcast filtered by chip label: reaches already-mounted chips; new chips also have initial text in URL.
    let _ = app.emit("rdp:chip-label", DragChipLabelPayload { label: label.clone(), text });

    if show.unwrap_or(true) {
        if let Ok(cursor) = chip.cursor_position()
            && cursor.x.is_finite() && cursor.y.is_finite()
        {
            let win_x = (cursor.x - grab_x).round() as i32;
            let win_y = (cursor.y - grab_y).round() as i32;
            let _ = chip.set_position(PhysicalPosition::new(win_x, win_y));
        }
        let _ = chip.set_ignore_cursor_events(true);
        chip.show().map_err(|error| CommandError::new(format!("显示拖拽预览失败: {error}")))?;
    }
    Ok(label)
}

/// Hides a pool chip back into the standby pool without destroying its WebView2 runtime,
/// so the next drag reuses a live window with zero startup delay. Adopted windows are untouched.
#[tauri::command]
pub async fn release_drag_chip<R: tauri::Runtime>(app: AppHandle<R>, label: String) -> CommandResult<()> {
    if label.starts_with("rdp-chip-")
        && let Some(chip) = app.get_webview_window(&label)
        && is_free_drag_chip(&chip)
    {
        let _ = chip.set_ignore_cursor_events(true);
        let _ = chip.hide();
    }
    Ok(())
}

#[tauri::command]
pub async fn stop_rdp_session(state: State<'_, DesktopState>, id: String) -> CommandResult<()> {
    state.rdp.stop(&id);
    Ok(())
}

const LEGACY_WINDOW_STATE_FILE: &str = ".window-state.json";
const MAIN_WINDOW_GEOMETRY_FILE: &str = "main-window-geometry.json";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
struct MainWindowGeometry {
    width: u32,
    height: u32,
    maximized: bool,
}

impl Default for MainWindowGeometry {
    fn default() -> Self {
        Self {
            width: 1280,
            height: 800,
            maximized: false,
        }
    }
}

fn load_main_window_geometry(path: &Path) -> MainWindowGeometry {
    std::fs::read_to_string(path)
        .ok()
        .and_then(|raw| serde_json::from_str::<MainWindowGeometry>(&raw).ok())
        .unwrap_or_default()
}

fn save_main_window_geometry(path: &Path, geometry: MainWindowGeometry) {
    if let Ok(json) = serde_json::to_string_pretty(&geometry)
        && let Err(error) = std::fs::write(path, json)
    {
        tracing::warn!(%error, path = %path.display(), "failed to save main window geometry");
    }
}

fn clamp_main_window_size(
    width: u32,
    height: u32,
    work_width: u32,
    work_height: u32,
) -> (u32, u32) {
    let max_w = work_width.max(900);
    let max_h = work_height.max(600);
    (width.clamp(900, max_w), height.clamp(600, max_h))
}

fn centered_on_work_area(
    area_x: i32,
    area_y: i32,
    work_width: u32,
    work_height: u32,
    win_width: u32,
    win_height: u32,
) -> (i32, i32) {
    let x = area_x as i64 + ((work_width as i64 - win_width as i64).max(0) / 2);
    let y = area_y as i64 + ((work_height as i64 - win_height as i64).max(0) / 2);
    (
        x.clamp(i32::MIN as i64, i32::MAX as i64) as i32,
        y.clamp(i32::MIN as i64, i32::MAX as i64) as i32,
    )
}

/// Places the hidden main window on the primary monitor's work area so it never
/// restores onto a disconnected or virtual secondary display.
fn place_main_window_on_primary<R: tauri::Runtime>(
    window: &WebviewWindow<R>,
    geometry: MainWindowGeometry,
) {
    let Ok(Some(primary)) = window.primary_monitor() else {
        return;
    };
    let area = primary.work_area();
    let (width, height) = clamp_main_window_size(
        geometry.width,
        geometry.height,
        area.size.width,
        area.size.height,
    );
    let (x, y) = centered_on_work_area(
        area.position.x,
        area.position.y,
        area.size.width,
        area.size.height,
        width,
        height,
    );
    let _ = window.unmaximize();
    let _ = window.set_size(PhysicalSize::new(width, height));
    let _ = window.set_position(PhysicalPosition::new(x, y));
    if geometry.maximized {
        let _ = window.maximize();
    }
}

pub(crate) fn reveal_main_window<R: tauri::Runtime>(app: &AppHandle<R>) {
    if let Some(window) = app.get_webview_window("main") {
        if window.is_minimized().unwrap_or(false) {
            let _ = window.unminimize();
        }
        if !window.is_visible().unwrap_or(false) {
            let _ = window.show();
        }
        let _ = window.set_focus();
    }
}

/// Persisted geometry file plus the shared in-memory geometry slot.
type GeometryState = (PathBuf, Arc<Mutex<MainWindowGeometry>>);

fn setup_main_window_geometry<R: tauri::Runtime>(
    app: &tauri::App<R>,
    config_dir: &Path,
) -> GeometryState {
    // Remove the legacy plugin cache that pinned main to a secondary/virtual screen
    // and accumulated stale detached-window labels forever.
    let _ = std::fs::remove_file(config_dir.join(LEGACY_WINDOW_STATE_FILE));

    let geometry_path = config_dir.join(MAIN_WINDOW_GEOMETRY_FILE);
    let initial = load_main_window_geometry(&geometry_path);
    let tracked = Arc::new(Mutex::new(initial));

    if let Some(main) = app.get_webview_window("main") {
        place_main_window_on_primary(&main, initial);
        let tracked_resize = Arc::clone(&tracked);
        let watched = main.clone();
        main.on_window_event(move |event| {
            if let WindowEvent::Resized(size) = event
                && let Ok(mut geometry) = tracked_resize.try_lock()
            {
                geometry.maximized = watched.is_maximized().unwrap_or(false);
                if !geometry.maximized && size.width >= 900 && size.height >= 600 {
                    geometry.width = size.width;
                    geometry.height = size.height;
                }
            }
        });

        // Safety net: never leave the app permanently invisible if frontend JS fails to boot.
        let fallback_app = app.handle().clone();
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(Duration::from_secs(3)).await;
            reveal_main_window(&fallback_app);
        });
    }

    (geometry_path, tracked)
}

pub fn run() {
    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            reveal_main_window(app);
        }))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_global_shortcut::Builder::new().build());
    let exit_state: Arc<Mutex<Option<GeometryState>>> = Arc::new(Mutex::new(None));
    let exit_state_in_setup = Arc::clone(&exit_state);

    let app = builder
        .setup(move |app| {
            let config_dir = app.path().app_config_dir().map_err(|error| error.to_string())?;
            std::fs::create_dir_all(&config_dir).map_err(|error| error.to_string())?;
            let geometry_state = setup_main_window_geometry(app, &config_dir);
            if let Ok(mut slot) = exit_state_in_setup.lock() {
                *slot = Some(geometry_state);
            }

            let directory = app.path().app_data_dir().map_err(|error| error.to_string())?;
            std::fs::create_dir_all(&directory).map_err(|error| error.to_string())?;
            let store = tauri::async_runtime::block_on(Store::open(&directory.join("crablink.db")))?;
            let vault = PasswordVault::load_or_create(&directory)?;
            let rdp = tauri::async_runtime::block_on(RdpGateway::start(store.clone()))?;
            app.manage(DesktopState { store: store.clone(), rdp, vault });
            app.manage(DragChipPool::default());
            app.manage(crate::tray::AppLifecycle::default());
            app.manage(crate::updater::UpdaterState::load(&config_dir));
            crate::updater::spawn_background_update_check(app.handle().clone());
            if let Err(error) = crate::tray::setup_tray(app) {
                tracing::warn!(%error, "failed to initialize system tray");
            }
            crate::tray::install_main_window_close_guard(app);
            tauri::async_runtime::spawn(async move {
                match store.legacy_credential_ids().await {
                    Ok(ids) => {
                        for id in ids {
                            if let Err(error) = load_password(&store, &vault, &id).await {
                                tracing::warn!(%error, connection_id = %id, "failed to migrate legacy keyring password");
                            }
                        }
                    }
                    Err(error) => tracing::warn!(%error, "failed to query legacy keyring passwords"),
                }
            });
            if let Err(error) = app.global_shortcut().on_shortcut("alt+m", |handle, _shortcut, event| {
                if event.state() == ShortcutState::Pressed {
                    reveal_main_window(handle);
                }
            }) {
                tracing::warn!(%error, "Alt+M is unavailable; continuing without the global shortcut");
            }
            crate::quick_search::setup_quick_search_shortcut(
                app,
                crate::quick_search::QuickSearchShortcutState::load(&config_dir),
            );
            tracing::info!(database = %directory.join("crablink.db").display(), "desktop RDP store initialized");
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            health_check,
            test_connection_connectivity,
            crate::backup::export_connections_backup,
            crate::backup::import_connections_backup,
            list_connections,
            get_connection,
            create_connection,
            update_connection,
            get_connection_password,
            delete_connection,
            prepare_rdp_session,
            attach_rdp_session,
            detach_rdp_session,
            stop_rdp_session,
            acquire_drag_chip,
            release_drag_chip,
            crate::import_1remote::pick_1remote_db,
            crate::import_1remote::preview_1remote,
            crate::import_1remote::import_1remote,
            get_app_version,
            crate::updater::get_update_config,
            crate::updater::set_update_config,
            crate::updater::check_for_update_command,
            crate::updater::install_update,
            crate::tray::hide_main_window_to_tray,
            crate::tray::quit_app,
            crate::quick_search::get_quick_search_shortcut,
            crate::quick_search::set_quick_search_shortcut,
            crate::quick_search::open_quick_search_window,
            crate::quick_search::notify_quick_search_shown,
            crate::quick_search::open_connection_in_main_window,
        ])
        .build(tauri::generate_context!())
        .expect("error while building CrabLink desktop");

    app.run(move |_app_handle, event| {
        if matches!(event, RunEvent::Exit)
            && let Ok(slot) = exit_state.lock()
            && let Some((path, tracked)) = slot.as_ref()
            && let Ok(geometry) = tracked.lock()
        {
            save_main_window_geometry(path, *geometry);
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::Protocol;

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn detach_command_registers_an_independent_rdp_window() {
        let store = Store::memory().await.unwrap();
        let connection = store
            .create(
                &ConnectionInput {
                    name: "native window test".into(),
                    protocol: Protocol::Rdp,
                    host: "127.0.0.1".into(),
                    port: 3389,
                    username: "tester".into(),
                    tags: Vec::new(),
                    description: String::new(),
                    password: None,
                    clear_password: false,
                    width: 1280,
                    height: 720,
                    scale_factor: 100,
                    dynamic_resolution: true,
                    clipboard: true,
                },
                None,
            )
            .await
            .unwrap();
        let rdp = RdpGateway::start(store.clone()).await.unwrap();
        let app = tauri::test::mock_app();
        let vault = PasswordVault::load_or_create(tempfile::tempdir().unwrap().path()).unwrap();
        app.manage(DesktopState { store, rdp, vault });

        let label = detach_rdp_session(
            app.handle().clone(),
            connection.id.clone(),
            Some("session123".into()),
            Some(120.0),
            Some(96.0),
            Some(1024.0),
            Some(640.0),
            None,
            None,
        )
        .await
        .unwrap();
        let window = app
            .get_webview_window(&label)
            .expect("detached RDP window was not registered");
        assert!(!window.is_decorated().unwrap());
        assert!(label.starts_with("rdp-"));

        // Shared session host uses a fixed label and reuses the existing window on repeat calls.
        let host_first = detach_rdp_session(
            app.handle().clone(),
            connection.id.clone(),
            None,
            None,
            None,
            None,
            None,
            None,
            Some(true),
        )
        .await
        .unwrap();
        let host_second = detach_rdp_session(
            app.handle().clone(),
            connection.id,
            None,
            None,
            None,
            None,
            None,
            None,
            Some(true),
        )
        .await
        .unwrap();
        assert_eq!(host_first, "rdp-session-host");
        assert_eq!(host_second, "rdp-session-host");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn drag_chip_pool_pre_warms_once_and_reuses_idle_window_until_adopted() {
        let app = tauri::test::mock_app();
        app.manage(DragChipPool::default());
        let handle = app.handle().clone();

        let prewarm_label = acquire_drag_chip(
            handle.clone(),
            app.state::<DragChipPool>(),
            String::new(),
            0.0,
            0.0,
            Some(false),
        )
        .await
        .unwrap();
        assert!(prewarm_label.starts_with("rdp-chip-"));
        let count_after_prewarm = app.webview_windows().len();

        // Repeated acquire while idle reuses the exact same pre-warmed native window.
        let reused = acquire_drag_chip(
            handle.clone(),
            app.state::<DragChipPool>(),
            "中文 会话".into(),
            10.0,
            8.0,
            Some(true),
        )
        .await
        .unwrap();
        assert_eq!(reused, prewarm_label);
        assert_eq!(app.webview_windows().len(), count_after_prewarm);
        assert!(percent_encode_query("中文 A&B").starts_with("%E4%B8%AD"));
        assert!(!percent_encode_query("中文 A&B").contains('&'));

        // Non-pool labels are ignored by release; pool chip release leaves window alive for reuse.
        release_drag_chip(handle.clone(), "rdp-session-host".into()).await.unwrap();
        release_drag_chip(handle.clone(), prewarm_label.clone()).await.unwrap();
        let after_release = acquire_drag_chip(
            handle,
            app.state::<DragChipPool>(),
            "下一台".into(),
            0.0,
            0.0,
            Some(true),
        )
        .await
        .unwrap();
        assert_eq!(after_release, prewarm_label);
        assert_eq!(app.webview_windows().len(), count_after_prewarm);
    }

    #[tokio::test]
    async fn connectivity_probe_reports_reachable_and_unreachable() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let reachable = test_connection_connectivity("127.0.0.1".into(), port).await.unwrap();
        assert!(reachable.reachable);
        assert!(reachable.latency_ms.is_some());
        drop(listener);

        let closed = test_connection_connectivity("127.0.0.1".into(), port).await.unwrap();
        assert!(!closed.reachable);
        assert!(closed.error.is_some());
        assert!(test_connection_connectivity("bad host".into(), 3389).await.is_err());
        assert!(test_connection_connectivity("127.0.0.1".into(), 0).await.is_err());
    }

    #[test]
    fn main_window_geometry_centers_inside_primary_work_area_and_clamps_oversize() {
        assert_eq!(clamp_main_window_size(1384, 830, 1792, 1120), (1384, 830));
        assert_eq!(clamp_main_window_size(5000, 4000, 1792, 1080), (1792, 1080));
        assert_eq!(clamp_main_window_size(10, 10, 1792, 1080), (900, 600));
        assert_eq!(
            centered_on_work_area(0, 0, 1792, 1080, 1280, 800),
            (256, 140)
        );
        // Secondary / virtual monitor coordinates must never be part of placement.
        assert_eq!(
            centered_on_work_area(0, 0, 2240, 1400, 1280, 800),
            (480, 300)
        );
    }

    #[test]
    fn main_window_geometry_loads_defaults_and_survives_corrupt_cache() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(MAIN_WINDOW_GEOMETRY_FILE);
        assert_eq!(
            load_main_window_geometry(&path),
            MainWindowGeometry::default()
        );

        let custom = MainWindowGeometry {
            width: 1440,
            height: 900,
            maximized: true,
        };
        save_main_window_geometry(&path, custom);
        assert_eq!(load_main_window_geometry(&path), custom);

        std::fs::write(&path, "{not json").unwrap();
        assert_eq!(
            load_main_window_geometry(&path),
            MainWindowGeometry::default()
        );
    }

    #[tokio::test]
    async fn saved_passwords_are_encrypted_in_sqlite_and_can_be_revealed() {
        let store = Store::memory().await.unwrap();
        let vault = PasswordVault::from_bytes([42_u8; 32]);
        let mut input = ConnectionInput {
            name: "vault-test".into(),
            protocol: crate::models::Protocol::Rdp,
            host: "127.0.0.1".into(),
            port: 3389,
            username: "administrator".into(),
            tags: Vec::new(),
            description: String::new(),
            password: Some("Initial-Pass!".into()),
            clear_password: false,
            width: 1920,
            height: 1080,
            scale_factor: 100,
            dynamic_resolution: true,
            clipboard: true,
        };
        let created = create_with_password(&store, &vault, input.clone())
            .await
            .unwrap();
        assert!(created.has_password);
        let ciphertext = store
            .password_ciphertext(&created.id)
            .await
            .unwrap()
            .unwrap();
        assert_ne!(ciphertext, "Initial-Pass!");
        assert!(!ciphertext.contains("Initial"));
        assert_eq!(
            &*load_password(&store, &vault, &created.id)
                .await
                .unwrap()
                .unwrap(),
            "Initial-Pass!"
        );

        input.password = None;
        let kept = update_with_password(&store, &vault, &created.id, input.clone())
            .await
            .unwrap();
        assert!(kept.has_password);
        assert_eq!(
            store
                .password_ciphertext(&created.id)
                .await
                .unwrap()
                .as_deref(),
            Some(ciphertext.as_str())
        );

        input.clear_password = true;
        let cleared = update_with_password(&store, &vault, &created.id, input)
            .await
            .unwrap();
        assert!(!cleared.has_password);
        assert_eq!(store.password_ciphertext(&created.id).await.unwrap(), None);
    }

    #[tokio::test]
    async fn legacy_keyring_password_is_migrated_to_sqlite_and_cleaned_up() {
        use std::sync::{Arc, Mutex};

        let store = Store::memory().await.unwrap();
        let vault = PasswordVault::from_bytes([11_u8; 32]);
        let input = ConnectionInput {
            name: "legacy-keyring".into(),
            protocol: crate::models::Protocol::Rdp,
            host: "127.0.0.1".into(),
            port: 3389,
            username: "administrator".into(),
            tags: Vec::new(),
            description: String::new(),
            password: None,
            clear_password: false,
            width: 1920,
            height: 1080,
            scale_factor: 100,
            dynamic_resolution: true,
            clipboard: true,
        };
        let created = store.create(&input, None).await.unwrap();
        store
            .simulate_legacy_keyring_marker(&created.id)
            .await
            .unwrap();
        assert!(store.get(&created.id).await.unwrap().unwrap().has_password);

        let legacy_value = Arc::new(Mutex::new(Some("Legacy@Pass123".to_owned())));
        let get_value = Arc::clone(&legacy_value);
        let delete_value = Arc::clone(&legacy_value);
        let loaded = load_password_with_legacy(
            &store,
            &vault,
            &created.id,
            move |_| async move { Ok(get_value.lock().unwrap().clone()) },
            move |_| async move {
                *delete_value.lock().unwrap() = None;
                Ok(())
            },
        )
        .await
        .unwrap()
        .unwrap();
        assert_eq!(&*loaded, "Legacy@Pass123");
        assert_eq!(
            *legacy_value.lock().unwrap(),
            None,
            "legacy keyring entry must be removed"
        );
        let stored = store
            .password_ciphertext(&created.id)
            .await
            .unwrap()
            .unwrap();
        assert_ne!(stored, "Legacy@Pass123");
        assert_eq!(
            store.legacy_credential_ids().await.unwrap(),
            Vec::<String>::new()
        );

        let second = load_password_with_legacy(
            &store,
            &vault,
            &created.id,
            |_| async { panic!("must read from SQLite after migration") },
            |_| async { panic!("must not touch legacy keyring after migration") },
        )
        .await
        .unwrap()
        .unwrap();
        assert_eq!(&*second, "Legacy@Pass123");
    }
}
