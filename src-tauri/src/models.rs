use std::{fmt, str::FromStr};

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Protocol {
    Rdp,
}

impl Protocol {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Rdp => "rdp",
        }
    }
}

impl FromStr for Protocol {
    type Err = String;

    fn from_str(value: &str) -> Result<Self, Self::Err> {
        match value {
            "rdp" => Ok(Self::Rdp),
            _ => Err("数据库中存在不受支持的历史协议记录".into()),
        }
    }
}

impl fmt::Display for Protocol {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Connection {
    pub id: String,
    pub name: String,
    pub protocol: Protocol,
    pub host: String,
    pub port: u16,
    pub username: String,
    pub tags: Vec<String>,
    pub description: String,
    pub has_password: bool,
    pub server_key_fingerprint: Option<String>,
    pub width: u16,
    pub height: u16,
    pub scale_factor: u32,
    pub dynamic_resolution: bool,
    pub clipboard: bool,
    pub last_used_at: Option<DateTime<Utc>>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionInput {
    pub name: String,
    pub protocol: Protocol,
    pub host: String,
    pub port: u16,
    #[serde(default)]
    pub username: String,
    #[serde(default)]
    pub tags: Vec<String>,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub password: Option<String>,
    #[serde(default)]
    pub clear_password: bool,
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

impl ConnectionInput {
    pub fn validate(&self) -> Result<(), String> {
        if self.protocol != Protocol::Rdp {
            return Err("仅支持 RDP 连接".into());
        }
        let name_length = self.name.chars().count();
        if name_length == 0
            || name_length > 128
            || self.name.trim() != self.name
            || self.name.chars().any(char::is_control)
        {
            return Err("连接名称无效".into());
        }
        if self.host.is_empty()
            || self.host.len() > 253
            || self.host.trim() != self.host
            || self.host.contains(['/', '\\', '@', '\0'])
            || self.host.chars().any(char::is_whitespace)
        {
            return Err("主机地址必须是 DNS 名称或 IP 地址".into());
        }
        if self.port == 0 {
            return Err("端口必须在 1-65535 之间".into());
        }
        if self.username.chars().count() > 255 || self.username.contains('\0') {
            return Err("登录账号无效".into());
        }
        if self.description.chars().count() > 2000 {
            return Err("备注过长".into());
        }
        if self.tags.len() > 20
            || self
                .tags
                .iter()
                .any(|tag| tag.is_empty() || tag.chars().count() > 32 || tag.trim() != tag)
        {
            return Err("最多允许 20 个非空标签，每个标签最多 32 个字符".into());
        }
        if self.clear_password && self.password.is_some() {
            return Err("不能同时设置和清除密码".into());
        }
        if self
            .password
            .as_ref()
            .is_some_and(|password| password.is_empty() || password.len() > 4096)
        {
            return Err("RDP 密码无效".into());
        }
        let pixels = usize::from(self.width) * usize::from(self.height);
        if self.width < 200
            || self.height < 200
            || pixels
                .checked_mul(4)
                .is_none_or(|bytes| bytes > 64 * 1024 * 1024)
            || !(100..=500).contains(&self.scale_factor)
        {
            return Err("RDP 分辨率或缩放设置无效".into());
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn input() -> ConnectionInput {
        ConnectionInput {
            name: "server".into(),
            protocol: Protocol::Rdp,
            host: "server.local".into(),
            port: 3389,
            username: "ops".into(),
            tags: vec!["test".into()],
            description: String::new(),
            password: None,
            clear_password: false,
            width: 1920,
            height: 1080,
            scale_factor: 100,
            dynamic_resolution: true,
            clipboard: true,
        }
    }

    #[test]
    fn validates_rdp_host_account_and_display() {
        assert!(input().validate().is_ok());
        let mut invalid = input();
        invalid.host = "rdp://server.local".into();
        assert!(invalid.validate().is_err());
        let mut invalid = input();
        invalid.width = 8192;
        invalid.height = 8192;
        assert!(invalid.validate().is_err());
        let mut invalid = input();
        invalid.scale_factor = 99;
        assert!(invalid.validate().is_err());
    }
}
