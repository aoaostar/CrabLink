use std::{path::Path, str::FromStr, time::Duration};

use chrono::{DateTime, Utc};
use sqlx::{
    AssertSqlSafe, FromRow, SqlitePool,
    sqlite::{SqliteConnectOptions, SqliteJournalMode, SqlitePoolOptions},
};
use uuid::Uuid;

use crate::models::{Connection, ConnectionInput, Protocol};

#[derive(Clone)]
pub struct Store {
    pool: SqlitePool,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub enum PasswordUpdate {
    Keep,
    Set(String),
    Clear,
}

#[derive(FromRow)]
struct ConnectionRow {
    id: String,
    name: String,
    protocol: String,
    host: String,
    port: i64,
    username: String,
    width: i64,
    height: i64,
    scale_factor: i64,
    dynamic_resolution: bool,
    clipboard: bool,
    tags: String,
    description: String,
    credential_id: Option<String>,
    password_ciphertext: Option<String>,
    host_key_fingerprint: Option<String>,
    last_used_at: Option<DateTime<Utc>>,
    created_at: DateTime<Utc>,
    updated_at: DateTime<Utc>,
}

impl ConnectionRow {
    fn into_connection(self) -> Result<Connection, String> {
        Ok(Connection {
            id: self.id,
            name: self.name,
            protocol: Protocol::from_str(&self.protocol)?,
            host: self.host,
            port: u16::try_from(self.port).map_err(|_| "数据库端口无效".to_owned())?,
            username: self.username,
            tags: serde_json::from_str(&self.tags).map_err(|_| "数据库标签格式无效".to_owned())?,
            description: self.description,
            has_password: self.password_ciphertext.is_some() || self.credential_id.is_some(),
            server_key_fingerprint: self.host_key_fingerprint,
            width: u16::try_from(self.width).map_err(|_| "数据库宽度无效".to_owned())?,
            height: u16::try_from(self.height).map_err(|_| "数据库高度无效".to_owned())?,
            scale_factor: u32::try_from(self.scale_factor)
                .map_err(|_| "数据库缩放比例无效".to_owned())?,
            dynamic_resolution: self.dynamic_resolution,
            clipboard: self.clipboard,
            last_used_at: self.last_used_at,
            created_at: self.created_at,
            updated_at: self.updated_at,
        })
    }
}

const COLUMNS: &str = "id, name, protocol, host, port, username, width, height, scale_factor, dynamic_resolution, clipboard, tags, description, credential_id, password_ciphertext, host_key_fingerprint, last_used_at, created_at, updated_at";

impl Store {
    pub async fn open(path: &Path) -> Result<Self, String> {
        let options = SqliteConnectOptions::new()
            .filename(path)
            .create_if_missing(true)
            .foreign_keys(true)
            .journal_mode(SqliteJournalMode::Wal)
            .busy_timeout(Duration::from_secs(5));
        let pool = SqlitePoolOptions::new()
            .max_connections(1)
            .acquire_timeout(Duration::from_secs(5))
            .connect_with(options)
            .await
            .map_err(|error| format!("无法打开本地数据库: {error}"))?;
        backup_before_profile_migration(&pool, path).await?;
        sqlx::migrate!("./migrations")
            .run(&pool)
            .await
            .map_err(|error| format!("数据库迁移失败: {error}"))?;
        Ok(Self { pool })
    }

    #[cfg(test)]
    pub async fn memory() -> Result<Self, String> {
        let options = SqliteConnectOptions::new()
            .filename(":memory:")
            .foreign_keys(true);
        let pool = SqlitePoolOptions::new()
            .max_connections(1)
            .connect_with(options)
            .await
            .map_err(|error| error.to_string())?;
        sqlx::migrate!("./migrations")
            .run(&pool)
            .await
            .map_err(|error| error.to_string())?;
        Ok(Self { pool })
    }

    pub async fn list(&self) -> Result<Vec<Connection>, String> {
        let rows = sqlx::query_as::<_, ConnectionRow>(AssertSqlSafe(format!(
            "SELECT {COLUMNS} FROM connections WHERE protocol = 'rdp' ORDER BY COALESCE(last_used_at, updated_at) DESC"
        )))
        .fetch_all(&self.pool)
        .await
        .map_err(|error| error.to_string())?;
        rows.into_iter()
            .map(ConnectionRow::into_connection)
            .collect()
    }

    pub async fn get(&self, id: &str) -> Result<Option<Connection>, String> {
        let row = sqlx::query_as::<_, ConnectionRow>(AssertSqlSafe(format!(
            "SELECT {COLUMNS} FROM connections WHERE id = ? AND protocol = 'rdp'"
        )))
        .bind(id)
        .fetch_optional(&self.pool)
        .await
        .map_err(|error| error.to_string())?;
        row.map(ConnectionRow::into_connection).transpose()
    }

    pub async fn create(
        &self,
        input: &ConnectionInput,
        password_ciphertext: Option<&str>,
    ) -> Result<Connection, String> {
        let id = Uuid::new_v4().to_string();
        let tags = serde_json::to_string(&input.tags).map_err(|error| error.to_string())?;
        sqlx::query("INSERT INTO connections (id, name, protocol, host, port, username, width, height, scale_factor, dynamic_resolution, clipboard, tags, description, credential_id, password_ciphertext) VALUES (?, ?, 'rdp', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
            .bind(&id).bind(&input.name).bind(&input.host).bind(input.port).bind(&input.username)
            .bind(input.width).bind(input.height).bind(input.scale_factor)
            .bind(input.dynamic_resolution).bind(input.clipboard).bind(tags)
            .bind(&input.description)
            .bind(password_ciphertext.map(|_| id.clone())).bind(password_ciphertext)
            .execute(&self.pool).await.map_err(|error| if error.to_string().contains("UNIQUE") { "同名连接已存在".into() } else { error.to_string() })?;
        self.get(&id)
            .await?
            .ok_or_else(|| "创建后无法读取连接".into())
    }

    pub async fn update(
        &self,
        id: &str,
        input: &ConnectionInput,
        password: PasswordUpdate,
    ) -> Result<Connection, String> {
        let (existing_credential_id, existing_password) = sqlx::query_as::<_, (Option<String>, Option<String>)>(
            "SELECT credential_id, password_ciphertext FROM connections WHERE id = ? AND protocol = 'rdp'",
        )
        .bind(id)
        .fetch_optional(&self.pool)
        .await
        .map_err(|error| error.to_string())?
        .ok_or_else(|| "连接不存在".to_owned())?;
        let (credential_id, password_ciphertext) = match password {
            PasswordUpdate::Keep => (existing_credential_id, existing_password),
            PasswordUpdate::Set(ciphertext) => (Some(id.to_owned()), Some(ciphertext)),
            PasswordUpdate::Clear => (None, None),
        };
        let tags = serde_json::to_string(&input.tags).map_err(|error| error.to_string())?;
        let result = sqlx::query("UPDATE connections SET name=?, protocol='rdp', host=?, port=?, username=?, width=?, height=?, scale_factor=?, dynamic_resolution=?, clipboard=?, tags=?, description=?, credential_id=?, password_ciphertext=?, updated_at=CURRENT_TIMESTAMP WHERE id=? AND protocol='rdp'")
            .bind(&input.name).bind(&input.host).bind(input.port).bind(&input.username)
            .bind(input.width).bind(input.height).bind(input.scale_factor)
            .bind(input.dynamic_resolution).bind(input.clipboard).bind(tags)
            .bind(&input.description).bind(credential_id)
            .bind(&password_ciphertext).bind(id)
            .execute(&self.pool).await.map_err(|error| if error.to_string().contains("UNIQUE") { "同名连接已存在".into() } else { error.to_string() })?;
        if result.rows_affected() != 1 {
            return Err("连接不存在".into());
        }
        self.get(id)
            .await?
            .ok_or_else(|| "更新后无法读取连接".into())
    }

    pub async fn password_ciphertext(&self, id: &str) -> Result<Option<String>, String> {
        sqlx::query_scalar::<_, Option<String>>(
            "SELECT password_ciphertext FROM connections WHERE id = ? AND protocol = 'rdp'",
        )
        .bind(id)
        .fetch_optional(&self.pool)
        .await
        .map_err(|error| error.to_string())?
        .ok_or_else(|| "连接不存在".to_owned())
    }

    pub async fn set_password_ciphertext(
        &self,
        id: &str,
        password_ciphertext: Option<&str>,
    ) -> Result<(), String> {
        let result = sqlx::query("UPDATE connections SET credential_id = CASE WHEN ? IS NOT NULL THEN id ELSE NULL END, password_ciphertext = ? WHERE id = ? AND protocol = 'rdp'")
            .bind(password_ciphertext).bind(password_ciphertext).bind(id)
            .execute(&self.pool).await.map_err(|error| error.to_string())?;
        if result.rows_affected() != 1 {
            return Err("连接不存在".into());
        }
        Ok(())
    }

    #[cfg(test)]
    pub async fn simulate_legacy_keyring_marker(&self, id: &str) -> Result<(), String> {
        sqlx::query(
            "UPDATE connections SET credential_id = id, password_ciphertext = NULL WHERE id = ?",
        )
        .bind(id)
        .execute(&self.pool)
        .await
        .map_err(|error| error.to_string())?;
        Ok(())
    }

    pub async fn legacy_credential_ids(&self) -> Result<Vec<String>, String> {
        sqlx::query_scalar("SELECT id FROM connections WHERE protocol = 'rdp' AND credential_id IS NOT NULL AND password_ciphertext IS NULL")
            .fetch_all(&self.pool)
            .await
            .map_err(|error| error.to_string())
    }

    pub async fn delete(&self, id: &str) -> Result<bool, String> {
        let result = sqlx::query("DELETE FROM connections WHERE id = ? AND protocol = 'rdp'")
            .bind(id)
            .execute(&self.pool)
            .await
            .map_err(|error| error.to_string())?;
        Ok(result.rows_affected() == 1)
    }

    pub async fn trust_server_key(
        &self,
        id: &str,
        fingerprint: &str,
    ) -> Result<Connection, String> {
        let result = sqlx::query("UPDATE connections SET host_key_fingerprint = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND protocol = 'rdp'")
            .bind(fingerprint).bind(id).execute(&self.pool).await.map_err(|error| error.to_string())?;
        if result.rows_affected() != 1 {
            return Err("RDP 连接不存在".into());
        }
        self.get(id).await?.ok_or_else(|| "连接不存在".into())
    }

    pub async fn mark_used(&self, id: &str) -> Result<(), String> {
        sqlx::query("UPDATE connections SET last_used_at = CURRENT_TIMESTAMP WHERE id = ? AND protocol = 'rdp'")
            .bind(id)
            .execute(&self.pool)
            .await
            .map_err(|error| error.to_string())?;
        Ok(())
    }

    pub async fn set_setting(&self, key: &str, value: &str) -> Result<(), String> {
        sqlx::query("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP")
            .bind(key).bind(value).execute(&self.pool).await.map_err(|error| error.to_string())?;
        Ok(())
    }

    pub async fn setting(&self, key: &str) -> Result<Option<String>, String> {
        sqlx::query_scalar("SELECT value FROM settings WHERE key = ?")
            .bind(key)
            .fetch_optional(&self.pool)
            .await
            .map_err(|error| error.to_string())
    }
}

async fn backup_before_profile_migration(pool: &SqlitePool, path: &Path) -> Result<(), String> {
    let table_exists = sqlx::query_scalar::<_, i64>(
        "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'connections'",
    )
    .fetch_one(pool)
    .await
    .map_err(|error| error.to_string())?
        > 0;
    if !table_exists {
        return Ok(());
    }
    let migrations_table_exists = sqlx::query_scalar::<_, i64>(
        "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = '_sqlx_migrations'",
    )
    .fetch_one(pool)
    .await
    .map_err(|error| error.to_string())?
        > 0;
    if migrations_table_exists {
        let profile_migration_applied = sqlx::query_scalar::<_, i64>(
            "SELECT COUNT(*) FROM _sqlx_migrations WHERE version = 2 AND success = 1",
        )
        .fetch_one(pool)
        .await
        .map_err(|error| error.to_string())?
            > 0;
        if profile_migration_applied {
            return Ok(());
        }
    }
    let backup = path.with_file_name(format!(
        "crablink-pre-rdp-{}.db",
        Utc::now().format("%Y%m%dT%H%M%S%.f")
    ));
    sqlx::query("VACUUM INTO ?")
        .bind(backup.to_string_lossy().as_ref())
        .execute(pool)
        .await
        .map_err(|error| format!("无法创建迁移前备份 {}: {error}", backup.display()))?;
    tracing::info!(backup = %backup.display(), "created SQLite backup before RDP profile migration");
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn input(name: &str) -> ConnectionInput {
        ConnectionInput {
            name: name.into(),
            protocol: Protocol::Rdp,
            host: "127.0.0.1".into(),
            port: 3389,
            username: "test".into(),
            tags: vec!["local".into()],
            description: "test server".into(),
            password: None,
            clear_password: false,
            width: 1920,
            height: 1080,
            scale_factor: 100,
            dynamic_resolution: true,
            clipboard: true,
        }
    }

    #[tokio::test]
    async fn rdp_crud_persists_encrypted_passwords_and_keeps_or_clears_them() {
        let store = Store::memory().await.unwrap();
        let created = store
            .create(&input("server-a"), Some("cipher-a"))
            .await
            .unwrap();
        assert!(created.has_password);
        assert_eq!(
            store
                .password_ciphertext(&created.id)
                .await
                .unwrap()
                .as_deref(),
            Some("cipher-a")
        );
        assert_eq!(
            store.legacy_credential_ids().await.unwrap(),
            Vec::<String>::new()
        );
        assert_eq!(created.width, 1920);

        let mut update = input("server-a-renamed");
        update.tags = vec!["prod".into(), "web".into()];
        let updated = store
            .update(&created.id, &update, PasswordUpdate::Keep)
            .await
            .unwrap();
        assert_eq!(updated.name, "server-a-renamed");
        assert_eq!(updated.tags, vec!["prod", "web"]);
        assert!(updated.has_password);
        assert_eq!(
            store
                .password_ciphertext(&created.id)
                .await
                .unwrap()
                .as_deref(),
            Some("cipher-a")
        );

        let updated = store
            .update(&created.id, &update, PasswordUpdate::Set("cipher-b".into()))
            .await
            .unwrap();
        assert!(updated.has_password);
        assert_eq!(
            store
                .password_ciphertext(&created.id)
                .await
                .unwrap()
                .as_deref(),
            Some("cipher-b")
        );

        let cleared = store
            .update(&created.id, &update, PasswordUpdate::Clear)
            .await
            .unwrap();
        assert!(!cleared.has_password);
        assert_eq!(store.password_ciphertext(&created.id).await.unwrap(), None);
        sqlx::query(
            "UPDATE connections SET credential_id = ?, password_ciphertext = NULL WHERE id = ?",
        )
        .bind(&created.id)
        .bind(&created.id)
        .execute(&store.pool)
        .await
        .unwrap();
        let kept_legacy = store
            .update(&created.id, &update, PasswordUpdate::Keep)
            .await
            .unwrap();
        assert!(kept_legacy.has_password);
        assert_eq!(
            store.legacy_credential_ids().await.unwrap(),
            vec![created.id.clone()]
        );
        store
            .set_password_ciphertext(&created.id, None)
            .await
            .unwrap();

        assert!(store.delete(&created.id).await.unwrap());
        assert!(store.list().await.unwrap().is_empty());
    }

    #[tokio::test]
    async fn duplicate_names_are_rejected() {
        let store = Store::memory().await.unwrap();
        store.create(&input("same"), None).await.unwrap();
        assert_eq!(
            store.create(&input("same"), None).await.unwrap_err(),
            "同名连接已存在"
        );
    }

    #[tokio::test]
    async fn sqlite_file_survives_reopen_and_persists_settings() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("persistent.db");
        {
            let store = Store::open(&path).await.unwrap();
            store
                .create(&input("persistent"), Some("cipher"))
                .await
                .unwrap();
            store.set_setting("theme", "dark").await.unwrap();
        }
        let reopened = Store::open(&path).await.unwrap();
        assert_eq!(reopened.list().await.unwrap()[0].name, "persistent");
        assert!(reopened.list().await.unwrap()[0].has_password);
        assert_eq!(
            reopened.setting("theme").await.unwrap().as_deref(),
            Some("dark")
        );
    }

    #[tokio::test]
    async fn legacy_protocol_is_preserved_but_not_listed_after_migration() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("legacy.db");
        let legacy = SqlitePoolOptions::new()
            .max_connections(1)
            .connect_with(
                SqliteConnectOptions::new()
                    .filename(&path)
                    .create_if_missing(true),
            )
            .await
            .unwrap();
        sqlx::migrate!("tests/legacy_migrations")
            .run(&legacy)
            .await
            .unwrap();
        sqlx::query("INSERT INTO connections (id, name, protocol, host, port, username, group_name, tags, description, favorite) VALUES ('legacy-id', 'legacy', 'ssh', 'old.local', 22, 'old', '', '[]', '', 0)")
            .execute(&legacy).await.unwrap();
        legacy.close().await;

        let store = Store::open(&path).await.unwrap();
        assert!(store.list().await.unwrap().is_empty());
        let protocol: String =
            sqlx::query_scalar("SELECT protocol FROM connections WHERE id = 'legacy-id'")
                .fetch_one(&store.pool)
                .await
                .unwrap();
        assert_eq!(protocol, "ssh");
        let backups = std::fs::read_dir(directory.path())
            .unwrap()
            .filter_map(Result::ok)
            .filter(|entry| {
                entry
                    .file_name()
                    .to_string_lossy()
                    .starts_with("crablink-pre-rdp-")
            })
            .count();
        assert_eq!(backups, 1);
    }

    #[tokio::test]
    async fn drop_domain_migration_folds_rdp_domain_into_username_without_extra_backups() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("with-domain.db");
        let staged_dir = directory.path().join("migrations-0001-0003");
        std::fs::create_dir(&staged_dir).unwrap();
        for name in [
            "0001_initial.sql",
            "0002_rdp_only_profiles.sql",
            "0003_database_passwords.sql",
        ] {
            std::fs::copy(Path::new("migrations").join(name), staged_dir.join(name)).unwrap();
        }
        let pool = SqlitePoolOptions::new()
            .max_connections(1)
            .connect_with(
                SqliteConnectOptions::new()
                    .filename(&path)
                    .create_if_missing(true),
            )
            .await
            .unwrap();
        sqlx::migrate::Migrator::new(staged_dir)
            .await
            .unwrap()
            .run(&pool)
            .await
            .unwrap();
        sqlx::query("INSERT INTO connections (id, name, protocol, host, port, username, domain, group_name, tags, description, favorite) VALUES ('rdp-domain', 'dom', 'rdp', 'rdp.local', 3389, 'alice', 'CORP', '', '[]', '', 0), ('ssh-domain', 'ssh', 'ssh', 'ssh.local', 22, 'bob', 'KEEP', '', '[]', '', 0)")
            .execute(&pool)
            .await
            .unwrap();
        pool.close().await;

        let store = Store::open(&path).await.unwrap();
        let domain_column_count = sqlx::query_scalar::<_, i64>(
            "SELECT COUNT(*) FROM pragma_table_info('connections') WHERE name = 'domain'",
        )
        .fetch_one(&store.pool)
        .await
        .unwrap();
        assert_eq!(domain_column_count, 0);
        assert_eq!(store.list().await.unwrap()[0].username, "CORP\\alice");
        let ssh_username: String =
            sqlx::query_scalar("SELECT username FROM connections WHERE id = 'ssh-domain'")
                .fetch_one(&store.pool)
                .await
                .unwrap();
        assert_eq!(ssh_username, "bob");
        store.pool.close().await;
        drop(store);

        let reopened = Store::open(&path).await.unwrap();
        drop(reopened);
        let backups = std::fs::read_dir(directory.path())
            .unwrap()
            .filter_map(Result::ok)
            .filter(|entry| {
                entry
                    .file_name()
                    .to_string_lossy()
                    .starts_with("crablink-pre-rdp-")
            })
            .count();
        assert_eq!(backups, 0);
    }
}
