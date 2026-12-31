use std::{collections::HashSet, path::PathBuf};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, State};
use tauri_plugin_dialog::DialogExt;

use crate::{
    commands::{CommandError, CommandResult, DesktopState, create_with_password},
    models::{Connection, ConnectionInput, Protocol},
};

pub const BACKUP_FORMAT: &str = "crablink-backup";
pub const BACKUP_VERSION: u32 = 1;
const MAX_BACKUP_CONNECTIONS: usize = 5000;

/// 备份中的单条连接：只包含配置字段，绝不包含密码与证书指纹。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BackupConnection {
    pub name: String,
    pub host: String,
    pub port: u16,
    #[serde(default)]
    pub username: String,
    #[serde(default)]
    pub tags: Vec<String>,
    #[serde(default)]
    pub description: String,
    #[serde(default = "default_width")]
    pub width: u16,
    #[serde(default = "default_height")]
    pub height: u16,
    #[serde(default = "default_scale")]
    pub scale_factor: u32,
    #[serde(default = "default_true")]
    pub dynamic_resolution: bool,
    #[serde(default = "default_true")]
    pub clipboard: bool,
}

fn default_width() -> u16 {
    1920
}
fn default_height() -> u16 {
    1080
}
fn default_scale() -> u32 {
    100
}
fn default_true() -> bool {
    true
}

#[derive(Debug, Serialize, Deserialize)]
pub struct BackupFile {
    pub format: String,
    pub version: u32,
    pub exported_at: String,
    pub connections: Vec<BackupConnection>,
}

impl From<&Connection> for BackupConnection {
    fn from(item: &Connection) -> Self {
        Self {
            name: item.name.clone(),
            host: item.host.clone(),
            port: item.port,
            username: item.username.clone(),
            tags: item.tags.clone(),
            description: item.description.clone(),
            width: item.width,
            height: item.height,
            scale_factor: item.scale_factor,
            dynamic_resolution: item.dynamic_resolution,
            clipboard: item.clipboard,
        }
    }
}

impl BackupConnection {
    fn into_input(self) -> ConnectionInput {
        ConnectionInput {
            name: self.name,
            protocol: Protocol::Rdp,
            host: self.host,
            port: self.port,
            username: self.username,
            tags: self.tags,
            description: self.description,
            password: None,
            clear_password: false,
            width: self.width,
            height: self.height,
            scale_factor: self.scale_factor,
            dynamic_resolution: self.dynamic_resolution,
            clipboard: self.clipboard,
        }
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupImportFailure {
    pub name: String,
    pub reason: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupImportResult {
    pub imported: usize,
    /// 同名连接默认跳过，避免覆盖本机已有配置与已保存密码。
    pub skipped: Vec<String>,
    pub failed: Vec<BackupImportFailure>,
}

#[tauri::command]
pub async fn export_connections_backup(
    app: AppHandle,
    state: State<'_, DesktopState>,
) -> CommandResult<Option<String>> {
    let items = state.store.list().await.map_err(CommandError::from)?;
    let backup = BackupFile {
        format: BACKUP_FORMAT.into(),
        version: BACKUP_VERSION,
        exported_at: chrono::Utc::now().to_rfc3339(),
        connections: items.iter().map(BackupConnection::from).collect(),
    };
    let json = serde_json::to_string_pretty(&backup)
        .map_err(|error| CommandError::new(format!("备份序列化失败: {error}")))?;
    let file_name = format!("crablink-backup-{}.json", chrono::Local::now().format("%Y%m%d-%H%M%S"));
    let picked = tauri::async_runtime::spawn_blocking(move || {
        app.dialog()
            .file()
            .set_title("导出 CrabLink 连接备份（不含密码）")
            .add_filter("CrabLink 备份", &["json"])
            .set_file_name(&file_name)
            .blocking_save_file()
    })
    .await
    .map_err(|error| CommandError::new(format!("保存对话框任务异常: {error}")))?;
    let Some(file) = picked else {
        return Ok(None);
    };
    let path = file
        .as_path()
        .ok_or_else(|| CommandError::new("无效的保存路径".into()))?;
    std::fs::write(path, json).map_err(|error| CommandError::new(format!("写入备份文件失败: {error}")))?;
    Ok(Some(path.to_string_lossy().into_owned()))
}

#[tauri::command]
pub async fn import_connections_backup(
    app: AppHandle,
    state: State<'_, DesktopState>,
) -> CommandResult<Option<BackupImportResult>> {
    let picked = tauri::async_runtime::spawn_blocking(move || {
        app.dialog()
            .file()
            .set_title("选择 CrabLink 备份文件")
            .add_filter("CrabLink 备份", &["json"])
            .blocking_pick_file()
    })
    .await
    .map_err(|error| CommandError::new(format!("文件选择任务异常: {error}")))?;
    let Some(file) = picked else {
        return Ok(None);
    };
    let path: PathBuf = file
        .as_path()
        .ok_or_else(|| CommandError::new("无效的文件路径".into()))?
        .to_path_buf();
    let raw = std::fs::read_to_string(&path)
        .map_err(|error| CommandError::new(format!("读取备份文件失败: {error}")))?;
    let backup: BackupFile = serde_json::from_str(&raw)
        .map_err(|_| CommandError::new("备份文件格式无效或已损坏".into()))?;
    if backup.format != BACKUP_FORMAT {
        return Err(CommandError::new("该文件不是 CrabLink 备份文件".into()));
    }
    if backup.version > BACKUP_VERSION {
        return Err(CommandError::new("备份文件来自更新版本，请升级 CrabLink 后再导入".into()));
    }
    if backup.connections.len() > MAX_BACKUP_CONNECTIONS {
        return Err(CommandError::new("备份中的连接数量超出上限".into()));
    }

    let mut names: HashSet<String> = state
        .store
        .list()
        .await
        .map_err(CommandError::from)?
        .iter()
        .map(|item| item.name.clone())
        .collect();
    let mut result = BackupImportResult {
        imported: 0,
        skipped: Vec::new(),
        failed: Vec::new(),
    };
    for item in backup.connections {
        if names.contains(&item.name) {
            result.skipped.push(item.name);
            continue;
        }
        let input = item.into_input();
        let name = input.name.clone();
        match create_with_password(&state.store, &state.vault, input).await {
            Ok(_) => {
                result.imported += 1;
                names.insert(name);
            }
            Err(reason) => result.failed.push(BackupImportFailure { name, reason }),
        }
    }
    Ok(Some(result))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_connection() -> Connection {
        Connection {
            id: "c-1".into(),
            name: "生产机".into(),
            protocol: Protocol::Rdp,
            host: "10.0.0.8".into(),
            port: 3389,
            username: "admin".into(),
            tags: vec!["生产".into()],
            description: "备份测试".into(),
            has_password: true,
            server_key_fingerprint: Some("SHA256:secret".into()),
            width: 1920,
            height: 1080,
            scale_factor: 100,
            dynamic_resolution: true,
            clipboard: true,
            last_used_at: None,
            created_at: chrono::Utc::now(),
            updated_at: chrono::Utc::now(),
        }
    }

    #[test]
    fn backup_json_never_contains_password_or_fingerprint() {
        let backup = BackupFile {
            format: BACKUP_FORMAT.into(),
            version: BACKUP_VERSION,
            exported_at: chrono::Utc::now().to_rfc3339(),
            connections: vec![BackupConnection::from(&sample_connection())],
        };
        let json = serde_json::to_string(&backup).unwrap();
        assert!(!json.contains("password"));
        assert!(!json.contains("fingerprint"));
        assert!(!json.contains("secret"));
        let parsed: BackupFile = serde_json::from_str(&json).unwrap();
        let input = parsed.connections.into_iter().next().unwrap().into_input();
        assert!(input.validate().is_ok());
        assert!(input.password.is_none());
        assert!(!input.clear_password);
        assert_eq!(input.name, "生产机");
    }

    #[test]
    fn backup_connection_defaults_survive_minimal_json() {
        let parsed: BackupConnection = serde_json::from_str(
            r#"{"name":"a","host":"h","port":3389}"#,
        )
        .unwrap();
        let input = parsed.into_input();
        assert_eq!((input.width, input.height, input.scale_factor), (1920, 1080, 100));
        assert!(input.dynamic_resolution && input.clipboard);
        assert!(input.validate().is_ok());
    }
}
