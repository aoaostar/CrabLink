use std::{
    collections::{HashMap, HashSet},
    path::{Path, PathBuf},
    time::Duration,
};

use aes::Aes256;
use base64::{Engine as _, engine::general_purpose::STANDARD};
use cbc::{
    Decryptor,
    cipher::{BlockModeDecrypt, KeyIvInit, block_padding::Pkcs7},
};
use hmac::{Hmac, KeyInit, Mac};
use md5::{Digest, Md5};
use pbkdf2::pbkdf2_hmac;
use serde::{Deserialize, Serialize};
use sha1::Sha1;
use sha2::Sha256;
use sqlx::{
    Row, SqlitePool,
    sqlite::{SqliteConnectOptions, SqlitePoolOptions},
};
use tauri::{AppHandle, Manager, State};
use tauri_plugin_dialog::DialogExt;
use zeroize::Zeroizing;

use crate::{
    commands::{CommandError, CommandResult, DesktopState, create_with_password},
    models::{Connection, ConnectionInput, Protocol},
    password_vault::PasswordVault,
    store::Store,
};

/// Official 1Remote release salt (compiled into `_1RM.Assert.STRING_SALT`).
/// 1Remote uses AES + PBKDF2-SHA1 with MD5(STRING_SALT)[..8] appended to a per-password random key.
const ONE_REMOTE_OFFICIAL_SALT: &str =
    "qjs6ouQnVD5DyAoyKexcBXou5m6Fg7w5D9KadZNyZFygCERnadFzAoeNLDZtKnkF";
const SEPARATOR: &str = "+?:?+-->";
const SECONDARY_FLAG: &str = "Secondary+Encryption+Flag-->";
const MAX_NAME_CHARS: usize = 128;

#[derive(Debug, Clone)]
pub struct OneRemoteRecord {
    pub source_id: String,
    pub name: String,
    pub host: String,
    pub port: Option<u16>,
    pub username: String,
    pub tags: Vec<String>,
    pub description: String,
    pub clipboard: bool,
    pub password_enc: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OneRemotePreviewItem {
    pub source_id: String,
    pub name: String,
    pub host: String,
    pub port: u16,
    pub username: String,
    pub tags: Vec<String>,
    pub has_password: bool,
    pub name_conflict: bool,
    pub password_warning: Option<String>,
    pub invalid_reason: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OneRemotePreview {
    pub path: String,
    pub default_path: String,
    pub items: Vec<OneRemotePreviewItem>,
    pub ignored_non_rdp: usize,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OneRemoteImportFailure {
    pub source_id: String,
    pub name: String,
    pub reason: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OneRemoteImportResult {
    pub imported: usize,
    pub failed: Vec<OneRemoteImportFailure>,
    pub password_failed: Vec<String>,
    pub ignored_non_rdp: usize,
    pub created: Vec<Connection>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "PascalCase")]
struct OneRemoteProfile {
    #[serde(default)]
    sqlite_database_path: String,
}

fn config_salt() -> String {
    let digest = Md5::digest(ONE_REMOTE_OFFICIAL_SALT.as_bytes());
    let hex: String = digest.iter().map(|b| format!("{b:02x}")).collect();
    hex[..8].to_owned()
}

/// Decrypts a 1Remote `SimpleStringEncipher` password into plaintext.
/// Layout: 48-char interleaved prefix (odd positions = 24-char random key, even = base64 chars),
/// remaining chars appended to base64. Base64 bytes = salt1(8) || salt2(8) || IV(16) || ct || HMAC(32).
/// Keys are PBKDF2-HMAC-SHA1(password=randomKey+salt8, 10,000 iterations, 32 bytes), AES-256-CBC + HMAC-SHA256.
pub fn decrypt_password(cipher_text: &str) -> Result<String, String> {
    if cipher_text.is_empty() {
        return Err("密码为空".into());
    }
    if cipher_text.starts_with(SECONDARY_FLAG) {
        return Err("已启用 1Remote 二次加密，暂不支持自动解密".into());
    }
    if cipher_text.len() <= 64 || !cipher_text.is_ascii() {
        return Err("密码密文长度不足或包含非 ASCII 字符".into());
    }
    let bytes = cipher_text.as_bytes();
    let mut b64_bytes = Vec::with_capacity(bytes.len() - 24);
    for b in &bytes[..48].iter().step_by(2).copied().collect::<Vec<_>>() {
        b64_bytes.push(*b);
    }
    b64_bytes.extend_from_slice(&bytes[48..]);
    let random_key: String = bytes[1..48]
        .iter()
        .step_by(2)
        .map(|b| char::from(*b))
        .collect();

    let raw = STANDARD
        .decode(&b64_bytes)
        .map_err(|_| "密码 Base64 解码失败".to_owned())?;
    // nonSecretPayload(16) + IV(16) + at least one AES block(16) + HMAC(32) = 80 bytes
    if raw.len() < 80 {
        return Err("密码密文数据不完整".into());
    }
    let salt1 = &raw[0..8];
    let salt2 = &raw[8..16];
    let iv = &raw[16..32];
    let tag_start = raw.len() - 32;

    let password = Zeroizing::new(format!("{random_key}{}", config_salt()));
    let mut crypt_key = Zeroizing::new([0_u8; 32]);
    let mut auth_key = Zeroizing::new([0_u8; 32]);
    pbkdf2_hmac::<Sha1>(password.as_bytes(), salt1, 10_000, &mut *crypt_key);
    pbkdf2_hmac::<Sha1>(password.as_bytes(), salt2, 10_000, &mut *auth_key);

    let mut mac = Hmac::<Sha256>::new_from_slice(&*auth_key)
        .map_err(|_| "无法初始化 HMAC 密钥".to_owned())?;
    mac.update(&raw[..tag_start]);
    mac.verify_slice(&raw[tag_start..])
        .map_err(|_| "密码 HMAC 校验失败（密钥不匹配或数据已损坏）".to_owned())?;

    let mut ct = raw[32..tag_start].to_vec();
    let decryptor = Decryptor::<Aes256>::new_from_slices(&*crypt_key, iv)
        .map_err(|_| "无法初始化 AES 解密密钥".to_owned())?;
    let plain = decryptor
        .decrypt_padded::<Pkcs7>(&mut ct)
        .map_err(|_| "密码 AES 解密失败".to_owned())?;
    let text = String::from_utf8(plain.to_vec()).map_err(|_| "密码明文编码无效".to_owned())?;
    let trimmed = match text.rfind(SEPARATOR) {
        Some(pos) => &text[..pos],
        None => &text,
    };
    Ok(trimmed.to_owned())
}

fn json_str(value: &serde_json::Value, key: &str) -> String {
    value
        .get(key)
        .and_then(serde_json::Value::as_str)
        .unwrap_or("")
        .to_owned()
}

fn parse_port(value: &serde_json::Value) -> Option<u16> {
    if let Some(n) = value.get("Port").and_then(serde_json::Value::as_u64) {
        return u16::try_from(n).ok().filter(|p| *p > 0);
    }
    let s = json_str(value, "Port");
    let s = s.trim();
    if s.is_empty() {
        return Some(3389);
    }
    s.parse::<u16>().ok().filter(|p| *p > 0)
}

fn parse_server_row(id: String, protocol: &str, json_text: &str) -> Option<OneRemoteRecord> {
    if !protocol.eq_ignore_ascii_case("RDP") {
        return None;
    }
    let value: serde_json::Value = serde_json::from_str(json_text).ok()?;
    let username_raw = json_str(&value, "UserName");
    let domain = json_str(&value, "Domain");
    let domain = domain.trim();
    let username = if domain.is_empty() {
        username_raw.trim().to_owned()
    } else {
        format!("{}\\{}", domain, username_raw.trim())
    };
    let tags = value
        .get("Tags")
        .and_then(serde_json::Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(serde_json::Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default();
    let clipboard = value
        .get("EnableClipboard")
        .and_then(serde_json::Value::as_bool)
        .unwrap_or(true);
    Some(OneRemoteRecord {
        source_id: id,
        name: json_str(&value, "DisplayName").trim().to_owned(),
        host: json_str(&value, "Address").trim().to_owned(),
        port: parse_port(&value),
        username,
        tags,
        description: json_str(&value, "Note"),
        clipboard,
        password_enc: json_str(&value, "Password"),
    })
}

async fn open_1remote_pool(db_path: &Path) -> Result<SqlitePool, String> {
    if !db_path.is_file() {
        return Err(format!("找不到 1Remote 数据库文件：{}", db_path.display()));
    }
    let options = SqliteConnectOptions::new()
        .filename(db_path)
        .create_if_missing(false)
        .read_only(true)
        .busy_timeout(Duration::from_secs(5));
    SqlitePoolOptions::new()
        .max_connections(1)
        .acquire_timeout(Duration::from_secs(5))
        .connect_with(options)
        .await
        .map_err(|error| format!("无法以只读方式打开 1Remote 数据库：{error}"))
}

/// Reads all RDP records from 1Remote `Servers` table. Returns (RDP records, ignored non-RDP count).
/// Malformed JSON rows are surfaced as records with `invalid_reason` via caller validation rather than silently dropped.
pub async fn read_servers(db_path: &Path) -> Result<(Vec<OneRemoteRecord>, usize), String> {
    let pool = open_1remote_pool(db_path).await?;
    let rows = sqlx::query("SELECT Id, Protocol, Json FROM Servers")
        .fetch_all(&pool)
        .await
        .map_err(|error| format!("无法读取 1Remote Servers 表（请确认选择的是 1Remote.db）：{error}"))?;
    pool.close().await;

    let mut records = Vec::new();
    let mut ignored_non_rdp = 0;
    for row in rows {
        let id: String = row.try_get("Id").map_err(|e| e.to_string())?;
        let protocol: String = row
            .try_get("Protocol")
            .unwrap_or_else(|_| "RDP".to_owned());
        let json_text: String = row.try_get("Json").map_err(|e| e.to_string())?;
        if !protocol.eq_ignore_ascii_case("RDP") {
            ignored_non_rdp += 1;
            continue;
        }
        if let Some(record) = parse_server_row(id.clone(), &protocol, &json_text) {
            records.push(record);
        } else {
            // Unparseable JSON: surface an item that cannot be selected, so nothing vanishes silently.
            records.push(OneRemoteRecord {
                source_id: id.clone(),
                name: format!("(解析失败 {id})"),
                host: String::new(),
                port: None,
                username: String::new(),
                tags: Vec::new(),
                description: String::new(),
                clipboard: true,
                password_enc: String::new(),
            });
        }
    }
    Ok((records, ignored_non_rdp))
}

fn build_input(
    record: &OneRemoteRecord,
    name: String,
    password: Option<String>,
) -> ConnectionInput {
    ConnectionInput {
        name,
        protocol: Protocol::Rdp,
        host: record.host.clone(),
        port: record.port.unwrap_or(0),
        username: record.username.clone(),
        tags: record.tags.clone(),
        description: record.description.clone(),
        password,
        clear_password: false,
        width: 1920,
        height: 1080,
        scale_factor: 100,
        dynamic_resolution: true,
        clipboard: record.clipboard,
    }
}

pub fn unique_name(desired: &str, used: &HashSet<String>) -> String {
    let base = desired.trim();
    if !used.contains(base) {
        return base.to_owned();
    }
    for n in 2..=1_000_000_u32 {
        let suffix = format!(" ({n})");
        let max_base_chars = MAX_NAME_CHARS.saturating_sub(suffix.chars().count()).max(1);
        let truncated: String = base.chars().take(max_base_chars).collect();
        let candidate = format!("{truncated}{suffix}");
        if !used.contains(&candidate) {
            return candidate;
        }
    }
    unreachable!("name suffix space exhausted")
}

fn build_preview_items(
    records: &[OneRemoteRecord],
    existing_names: &HashSet<String>,
) -> Vec<OneRemotePreviewItem> {
    let mut used_sim: HashSet<String> = existing_names.clone();
    records
        .iter()
        .map(|record| {
            let name_conflict = used_sim.contains(&record.name);
            used_sim.insert(record.name.clone());

            let password_warning = if record.password_enc.is_empty() {
                None
            } else {
                decrypt_password(&record.password_enc)
                    .err()
                    .map(|reason| format!("密码未导入（{reason}），可导入后手动补填"))
            };

            let input = build_input(record, record.name.clone(), None);
            let invalid_reason = input.validate().err().map(|reason| {
                if record.host.is_empty() {
                    "配置解析失败或缺少主机地址".to_owned()
                } else {
                    reason
                }
            });

            OneRemotePreviewItem {
                source_id: record.source_id.clone(),
                name: record.name.clone(),
                host: record.host.clone(),
                port: record.port.unwrap_or(0),
                username: record.username.clone(),
                tags: record.tags.clone(),
                has_password: !record.password_enc.is_empty(),
                name_conflict,
                password_warning,
                invalid_reason,
            }
        })
        .collect()
}

pub async fn import_records(
    store: &Store,
    vault: &PasswordVault,
    records: &[OneRemoteRecord],
    ignored_non_rdp: usize,
    selected_ids: &[String],
) -> Result<OneRemoteImportResult, String> {
    let by_id: HashMap<&str, &OneRemoteRecord> = records
        .iter()
        .map(|r| (r.source_id.as_str(), r))
        .collect();
    let mut used_names: HashSet<String> = store
        .list()
        .await?
        .into_iter()
        .map(|c| c.name)
        .collect();

    let mut seen_selected = HashSet::new();
    let mut imported = 0_usize;
    let mut failed = Vec::new();
    let mut password_failed = Vec::new();
    let mut created = Vec::new();

    for source_id in selected_ids {
        if !seen_selected.insert(source_id.as_str()) {
            continue;
        }
        let Some(record) = by_id.get(source_id.as_str()).copied() else {
            failed.push(OneRemoteImportFailure {
                source_id: source_id.clone(),
                name: source_id.clone(),
                reason: "原 1Remote 数据库中未找到该记录（可能已被修改）".into(),
            });
            continue;
        };

        // Reserve unique name before decrypting/validating so intra-batch duplicates also rename.
        let mut candidate_name = unique_name(&record.name, &used_names);
        let plaintext = if record.password_enc.is_empty() {
            None
        } else {
            match decrypt_password(&record.password_enc) {
                Ok(plain) if !plain.is_empty() => Some(plain),
                Ok(_) => None,
                Err(reason) => {
                    password_failed.push(format!("{candidate_name}：{reason}"));
                    None
                }
            }
        };

        // Retry on rare concurrent UNIQUE race in SQLite.
        let mut last_err: Option<String> = None;
        for _ in 0..3 {
            let input = build_input(record, candidate_name.clone(), plaintext.clone());
            if let Err(reason) = input.validate() {
                last_err = Some(reason);
                break;
            }
            match create_with_password(store, vault, input).await {
                Ok(conn) => {
                    used_names.insert(conn.name.clone());
                    imported += 1;
                    created.push(conn);
                    last_err = None;
                    break;
                }
                Err(err) if err.contains("同名连接已存在") => {
                    used_names.insert(candidate_name.clone());
                    candidate_name = unique_name(&record.name, &used_names);
                    last_err = Some(err);
                }
                Err(err) => {
                    last_err = Some(err);
                    break;
                }
            }
        }
        if let Some(reason) = last_err {
            used_names.insert(candidate_name.clone());
            failed.push(OneRemoteImportFailure {
                source_id: record.source_id.clone(),
                name: candidate_name,
                reason,
            });
        }
    }

    Ok(OneRemoteImportResult {
        imported,
        failed,
        password_failed,
        ignored_non_rdp,
        created,
    })
}

/// Resolves 1Remote.db path: honours `SqliteDatabasePath` in `%APPDATA%\1Remote\1Remote.json` (BOM tolerant),
/// falls back to `%APPDATA%\1Remote\1Remote.db`.
pub fn default_db_path_from_appdata(appdata: &Path) -> PathBuf {
    let root = appdata.join("1Remote");
    let profile_path = root.join("1Remote.json");
    if let Ok(raw) = std::fs::read_to_string(&profile_path) {
        let cleaned = raw.trim_start_matches('\u{feff}');
        if let Ok(profile) = serde_json::from_str::<OneRemoteProfile>(cleaned) {
            let configured = profile.sqlite_database_path.trim();
            if !configured.is_empty() {
                let candidate = PathBuf::from(configured);
                if candidate.is_file() {
                    return candidate;
                }
            }
        }
    }
    root.join("1Remote.db")
}

fn default_db_path(app: &AppHandle) -> Result<PathBuf, String> {
    let appdata = app
        .path()
        .data_dir()
        .map_err(|error| format!("无法定位系统 AppData 目录：{error}"))?;
    Ok(default_db_path_from_appdata(&appdata))
}

#[tauri::command]
pub async fn pick_1remote_db(app: AppHandle) -> Result<Option<String>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let builder = app
            .dialog()
            .file()
            .add_filter("1Remote 数据库", &["db"])
            .set_title("选择 1Remote.db 数据库文件");
        let builder = match default_db_path(&app).and_then(|p| {
            p.parent()
                .map(Path::to_path_buf)
                .ok_or_else(|| "无法定位默认目录".to_owned())
        }) {
            Ok(dir) => builder.set_directory(dir),
            Err(_) => builder,
        };
        builder
            .blocking_pick_file()
            .and_then(|picked| picked.as_path().map(|p| p.to_string_lossy().into_owned()))
    })
    .await
    .map_err(|error| format!("文件选择任务异常：{error}"))
}

#[tauri::command]
pub async fn preview_1remote(
    app: AppHandle,
    state: State<'_, DesktopState>,
    path: Option<String>,
) -> CommandResult<OneRemotePreview> {
    let default_path = default_db_path(&app).map_err(CommandError::from)?;
    let db_path = path
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| default_path.clone());

    let (records, ignored_non_rdp) = read_servers(&db_path)
        .await
        .map_err(CommandError::from)?;
    let existing_names: HashSet<String> = state
        .store
        .list()
        .await
        .map_err(CommandError::from)?
        .into_iter()
        .map(|c| c.name)
        .collect();

    let items = build_preview_items(&records, &existing_names);
    tracing::info!(path = %db_path.display(), items = items.len(), ignored_non_rdp, "1Remote preview loaded");
    Ok(OneRemotePreview {
        path: db_path.to_string_lossy().into_owned(),
        default_path: default_path.to_string_lossy().into_owned(),
        items,
        ignored_non_rdp,
    })
}

#[tauri::command]
pub async fn import_1remote(
    state: State<'_, DesktopState>,
    path: String,
    selected_ids: Vec<String>,
) -> CommandResult<OneRemoteImportResult> {
    let trimmed = path.trim();
    if trimmed.is_empty() {
        return Err(CommandError::new("请先选择 1Remote.db 数据库文件".into()));
    }
    let db_path = PathBuf::from(trimmed);
    let (records, ignored_non_rdp) = read_servers(&db_path)
        .await
        .map_err(CommandError::from)?;
    let result = import_records(
        &state.store,
        &state.vault,
        &records,
        ignored_non_rdp,
        &selected_ids,
    )
    .await
    .map_err(CommandError::from)?;
    tracing::info!(path = %db_path.display(), imported = result.imported, failed = result.failed.len(), password_failed = result.password_failed.len(), "1Remote import completed");
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::Protocol;

    // Ciphertext produced by official 1Remote `SimpleStringEncipher.Encrypt` with the official salt
    // for plaintext `CrabLink-Import-Test!中文+/?=<>&"'`.
    const OFFICIAL_VECTOR: &str = "S4JGNCD5vT6b1ygxwT9[xRSqeuNfaEq3X6kAluQ6JSFV4=TPh4KLrY9gJpSXAQXuhKuPmrfPW5JU8UP5/OmD/svGiakLBGQGaCRaNybcXmjhGNuFHgWZUMiLLmNzarTetS5kZMBDRNY69NQpfvFEKaqeNAjIiH0PVUc9tkfUZppQWuGjLkpLCE92Q/lO2syv+iI=";
    const OFFICIAL_PLAIN: &str = "CrabLink-Import-Test!中文+/?=<>&\"'";

    #[test]
    fn decrypts_official_ciphertext_vector_and_detects_tampering() {
        let plain = decrypt_password(OFFICIAL_VECTOR).expect("official vector must decrypt");
        assert_eq!(plain, OFFICIAL_PLAIN);

        assert!(decrypt_password("short").is_err());
        assert!(decrypt_password(&format!("{SECONDARY_FLAG}abc")).is_err());

        // Change one odd-position character (part of randomKey) -> HMAC tag must reject it.
        let mut bytes: Vec<u8> = OFFICIAL_VECTOR.bytes().collect();
        let pos = 1;
        bytes[pos] = if bytes[pos] == b'!' { b'"' } else { b'!' };
        let tampered = String::from_utf8(bytes).unwrap();
        assert!(decrypt_password(&tampered).is_err());
    }

    #[test]
    fn unique_name_handles_collisions_and_long_names() {
        let used = HashSet::from(["Hub A".to_owned(), "Hub A (2)".to_owned()]);
        assert_eq!(unique_name("Hub A", &used), "Hub A (3)");
        assert_eq!(unique_name("Hub B", &used), "Hub B");

        let long_base = "长".repeat(140);
        let candidate = unique_name(&long_base, &HashSet::from([long_base.clone()]));
        assert_eq!(candidate.chars().count(), MAX_NAME_CHARS);
        assert!(candidate.ends_with(" (2)"));
    }

    #[test]
    fn resolves_custom_path_from_bom_profile_and_falls_back() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("1Remote");
        std::fs::create_dir_all(&root).unwrap();
        let custom_db = root.join("custom-1remote.db");
        std::fs::write(&custom_db, b"").unwrap();

        // Default when no json
        assert_eq!(
            default_db_path_from_appdata(dir.path()),
            root.join("1Remote.db")
        );

        // With BOM json pointing to an existing custom file
        let json = format!(
            "\u{feff}{{\"SqliteDatabasePath\": {}}}",
            serde_json::to_string(&custom_db.to_string_lossy().to_string()).unwrap()
        );
        std::fs::write(root.join("1Remote.json"), json).unwrap();
        assert_eq!(default_db_path_from_appdata(dir.path()), custom_db);

        // Missing configured path falls back to default .db
        std::fs::write(
            root.join("1Remote.json"),
            "{\"SqliteDatabasePath\": \"D:\\\\nonexistent\\\\x.db\"}",
        )
        .unwrap();
        assert_eq!(
            default_db_path_from_appdata(dir.path()),
            root.join("1Remote.db")
        );
    }

    #[tokio::test]
    async fn imports_from_fixture_sqlite_db_with_rename_and_vault_roundtrip() {
        // Build a temporary 1Remote.db fixture containing non-RDP + 2 RDP rows.
        let dir = tempfile::tempdir().unwrap();
        let one_db = dir.path().join("1Remote.db");
        let options = SqliteConnectOptions::new().filename(&one_db).create_if_missing(true);
        let pool = SqlitePoolOptions::new().max_connections(1).connect_with(options).await.unwrap();
        sqlx::query("CREATE TABLE Servers (Id VARCHAR(64) PRIMARY KEY NOT NULL UNIQUE, Protocol VARCHAR(32) NOT NULL, ClassVersion VARCHAR(32) NOT NULL, Json TEXT NOT NULL)")
            .execute(&pool).await.unwrap();
        let rdp_json = |name: &str, addr: &str| serde_json::json!({
            "DisplayName": name, "Address": addr, "Port": "3389", "UserName": "admin",
            "Domain": "", "Tags": ["导入"], "EnableClipboard": true, "Password": OFFICIAL_VECTOR,
        })
        .to_string();
        for (id, proto, js) in [
            ("r1", "RDP", rdp_json("冲突主机", "192.168.1.1")),
            ("r2", "RDP", rdp_json("冲突主机", "192.168.1.2")),
            ("ssh1", "SSH", "{\"DisplayName\":\"ssh-box\"}".into()),
        ] {
            sqlx::query("INSERT INTO Servers (Id, Protocol, ClassVersion, Json) VALUES (?, ?, 'RDP.V1', ?)")
                .bind(id).bind(proto).bind(&js).execute(&pool).await.unwrap();
        }
        pool.close().await;

        let store = Store::memory().await.unwrap();
        let vault = PasswordVault::from_bytes([42_u8; 32]);
        store.create(&ConnectionInput {
            name: "冲突主机".into(),
            protocol: Protocol::Rdp,
            host: "192.168.9.9".into(),
            port: 3389,
            username: String::new(),
            tags: vec![],
            description: String::new(),
            password: None,
            clear_password: false,
            width: 1920,
            height: 1080,
            scale_factor: 100,
            dynamic_resolution: true,
            clipboard: true,
        }, None).await.unwrap();

        let (records, ignored) = read_servers(&one_db).await.unwrap();
        assert_eq!(records.len(), 2);
        assert_eq!(ignored, 1);

        // Preview flags both r1 and r2 as name conflicts, marks ssh not included.
        let existing = HashSet::from(["冲突主机".to_owned()]);
        let preview = build_preview_items(&records, &existing);
        assert!(preview[0].name_conflict && preview[1].name_conflict);
        assert!(preview[0].invalid_reason.is_none());
        assert!(preview[0].password_warning.is_none());

        // Select only r1 and r2 (simulate user unchecking an item later in UI too)
        let result = import_records(&store, &vault, &records, ignored, &["r2".into(), "r1".into(), "r2".into()])
            .await
            .unwrap();
        assert_eq!(result.imported, 2);
        assert_eq!(result.failed.len(), 0);
        assert!(result.password_failed.is_empty());
        assert_eq!(result.ignored_non_rdp, 1);
        assert_eq!(result.created[0].name, "冲突主机 (2)");
        assert_eq!(result.created[1].name, "冲突主机 (3)");
        assert!(result.created.iter().all(|c| c.has_password && c.width == 1920 && c.dynamic_resolution));

        // Stored password in SQLite vault matches original plaintext
        let ct = store.password_ciphertext(&result.created[0].id).await.unwrap().unwrap();
        let decrypted = vault.decrypt(&ct).unwrap();
        assert_eq!(&*decrypted, OFFICIAL_PLAIN);
        assert_eq!(store.list().await.unwrap().len(), 3);
    }

    #[tokio::test]
    async fn optional_real_1remote_db_verification_via_env() {
        let Ok(path) = std::env::var("CRABLINK_TEST_1REMOTE_DB") else {
            return;
        };
        let db_path = PathBuf::from(path);
        let (records, _) = read_servers(&db_path).await.unwrap();
        assert!(!records.is_empty());
        let mut decrypted_count = 0;
        for r in &records {
            if !r.password_enc.is_empty() {
                let p = decrypt_password(&r.password_enc).unwrap_or_else(|e| panic!("decrypt failed for {}: {e}", r.name));
                assert!(!p.is_empty());
                decrypted_count += 1;
            }
        }
        println!("verified {decrypted_count} non-empty passwords from real 1Remote.db");
        assert!(decrypted_count > 0);
    }
}
