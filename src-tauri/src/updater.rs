use std::{
    path::{Path, PathBuf},
    sync::Mutex,
    time::{Duration, Instant},
};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_updater::UpdaterExt;

pub const UPDATE_AVAILABLE_EVENT: &str = "crablink:update-available";
pub const UPDATE_PROGRESS_EVENT: &str = "crablink:update-progress";

const CONFIG_FILE_NAME: &str = "updater-config.json";
const MIN_INTERVAL_HOURS: u32 = 1;
const MAX_INTERVAL_HOURS: u32 = 168;
const BACKGROUND_TICK: Duration = Duration::from_secs(30);
const INITIAL_GRACE_PERIOD: Duration = Duration::from_secs(20);

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateAutoCheckConfig {
    pub enabled: bool,
    pub interval_hours: u32,
}

impl Default for UpdateAutoCheckConfig {
    fn default() -> Self {
        Self { enabled: true, interval_hours: 4 }
    }
}

impl UpdateAutoCheckConfig {
    pub fn normalized(mut self) -> Self {
        self.interval_hours = self.interval_hours.clamp(MIN_INTERVAL_HOURS, MAX_INTERVAL_HOURS);
        self
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateInfo {
    pub current_version: String,
    pub version: String,
    pub body: Option<String>,
    pub date: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateProgress {
    pub downloaded: u64,
    pub content_length: Option<u64>,
    pub finished: bool,
}

pub struct UpdaterState {
    config_path: PathBuf,
    config: Mutex<UpdateAutoCheckConfig>,
}

impl UpdaterState {
    pub fn load(config_dir: &Path) -> Self {
        let config_path = config_dir.join(CONFIG_FILE_NAME);
        let config = std::fs::read_to_string(&config_path)
            .ok()
            .and_then(|raw| serde_json::from_str::<UpdateAutoCheckConfig>(&raw).ok())
            .map(UpdateAutoCheckConfig::normalized)
            .unwrap_or_default();
        Self { config_path, config: Mutex::new(config) }
    }

    pub fn get_config(&self) -> UpdateAutoCheckConfig {
        self.config.lock().map(|cfg| cfg.clone()).unwrap_or_default()
    }

    pub fn set_config(&self, config: UpdateAutoCheckConfig) -> Result<UpdateAutoCheckConfig, String> {
        let normalized = config.normalized();
        if let Some(parent) = self.config_path.parent() {
            std::fs::create_dir_all(parent).map_err(|error| format!("无法创建配置目录：{error}"))?;
        }
        let json = serde_json::to_string_pretty(&normalized).map_err(|error| error.to_string())?;
        std::fs::write(&self.config_path, json).map_err(|error| format!("无法保存更新设置：{error}"))?;
        if let Ok(mut slot) = self.config.lock() {
            *slot = normalized.clone();
        }
        Ok(normalized)
    }
}

pub async fn check_for_update(app: &AppHandle) -> Result<Option<UpdateInfo>, String> {
    let updater = app.updater().map_err(|error| format!("更新器初始化失败：{error}"))?;
    match updater.check().await {
        Ok(Some(update)) => Ok(Some(UpdateInfo {
            current_version: update.current_version.clone(),
            version: update.version.clone(),
            body: update.body.clone(),
            date: update.date.map(|value| value.to_string()),
        })),
        Ok(None) => Ok(None),
        Err(tauri_plugin_updater::Error::ReleaseNotFound) => Ok(None),
        Err(error) => Err(format!("检查更新失败：{error}")),
    }
}

#[tauri::command]
pub fn get_update_config(state: tauri::State<'_, UpdaterState>) -> UpdateAutoCheckConfig {
    state.get_config()
}

#[tauri::command]
pub fn set_update_config(
    state: tauri::State<'_, UpdaterState>,
    config: UpdateAutoCheckConfig,
) -> Result<UpdateAutoCheckConfig, String> {
    state.set_config(config)
}

#[tauri::command]
pub async fn check_for_update_command(app: AppHandle) -> Result<Option<UpdateInfo>, String> {
    check_for_update(&app).await
}

#[tauri::command]
pub async fn install_update(app: AppHandle) -> Result<(), String> {
    let updater = app.updater().map_err(|error| format!("更新器初始化失败：{error}"))?;
    let update = updater
        .check()
        .await
        .map_err(|error| format!("检查更新失败：{error}"))?
        .ok_or_else(|| "当前已是最新版本，无需安装".to_string())?;

    let progress_app = app.clone();
    let mut downloaded = 0u64;
    update
        .download_and_install(
            move |chunk_length, content_length| {
                downloaded = downloaded.saturating_add(chunk_length as u64);
                let _ = progress_app.emit(
                    UPDATE_PROGRESS_EVENT,
                    UpdateProgress { downloaded, content_length, finished: false },
                );
            },
            {
                let done_app = app.clone();
                move || {
                    let _ = done_app.emit(
                        UPDATE_PROGRESS_EVENT,
                        UpdateProgress { downloaded: 0, content_length: None, finished: true },
                    );
                }
            },
        )
        .await
        .map_err(|error| format!("下载或安装更新失败：{error}"))?;

    app.restart();
}

pub fn spawn_background_update_check(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(INITIAL_GRACE_PERIOD).await;
        let mut last_check: Option<Instant> = None;
        loop {
            let cfg = app.state::<UpdaterState>().get_config();
            let due = last_check
                .map(|at| at.elapsed() >= Duration::from_secs(u64::from(cfg.interval_hours) * 3600))
                .unwrap_or(true);
            if cfg.enabled && due {
                last_check = Some(Instant::now());
                match check_for_update(&app).await {
                    Ok(Some(info)) => {
                        let _ = app.emit(UPDATE_AVAILABLE_EVENT, info);
                    }
                    Ok(None) => {}
                    Err(error) => tracing::warn!(%error, "background update check failed"),
                }
            }
            tokio::time::sleep(BACKGROUND_TICK).await;
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn config_defaults_and_persists_normalized_values() {
        let dir = tempfile::tempdir().unwrap();
        let state = UpdaterState::load(dir.path());
        assert_eq!(state.get_config(), UpdateAutoCheckConfig::default());

        let saved = state.set_config(UpdateAutoCheckConfig { enabled: false, interval_hours: 0 }).unwrap();
        assert_eq!(saved, UpdateAutoCheckConfig { enabled: false, interval_hours: 1 });

        let reloaded = UpdaterState::load(dir.path());
        assert_eq!(reloaded.get_config(), saved);

        let capped = reloaded.set_config(UpdateAutoCheckConfig { enabled: true, interval_hours: 9999 }).unwrap();
        assert_eq!(capped.interval_hours, MAX_INTERVAL_HOURS);
    }
}
