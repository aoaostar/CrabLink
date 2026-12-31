use std::{
    fs::{self, OpenOptions},
    io::Write,
    path::{Path, PathBuf},
};

use aes_gcm::{
    Aes256Gcm, Key, KeyInit, Nonce,
    aead::{Aead, Payload},
};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use zeroize::Zeroizing;

const KEY_FILE_NAME: &str = "credential-vault.key";
const NONCE_LEN: usize = 12;
const AAD: &[u8] = b"crablink.rdp.password.v1";

#[derive(Clone, Copy)]
pub struct PasswordVault {
    key: [u8; 32],
}

impl PasswordVault {
    pub fn load_or_create(data_dir: &Path) -> Result<Self, String> {
        fs::create_dir_all(data_dir).map_err(|error| format!("无法创建本地数据目录: {error}"))?;
        let path = data_dir.join(KEY_FILE_NAME);
        if path.exists() {
            return Self::from_file(&path);
        }

        let mut key = [0_u8; 32];
        getrandom::fill(&mut key).map_err(|error| format!("无法生成密码加密密钥: {error}"))?;
        let mut options = OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        match options.open(&path) {
            Ok(mut file) => {
                file.write_all(&key)
                    .map_err(|error| format!("无法保存密码加密密钥: {error}"))?;
                file.sync_all()
                    .map_err(|error| format!("无法同步密码加密密钥: {error}"))?;
            }
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
                return Self::from_file(&path);
            }
            Err(error) => return Err(format!("无法创建密码加密密钥文件: {error}")),
        }
        Ok(Self { key })
    }

    #[cfg(test)]
    pub fn from_bytes(key: [u8; 32]) -> Self {
        Self { key }
    }

    fn from_file(path: &PathBuf) -> Result<Self, String> {
        let bytes = Zeroizing::new(
            fs::read(path).map_err(|error| format!("无法读取密码加密密钥: {error}"))?,
        );
        if bytes.len() != 32 {
            return Err("密码加密密钥长度无效，请勿手动修改密钥文件".into());
        }
        let mut key = [0_u8; 32];
        key.copy_from_slice(&bytes);
        Ok(Self { key })
    }

    pub fn encrypt(&self, plaintext: &str) -> Result<String, String> {
        let key = Key::<Aes256Gcm>::from(self.key);
        let cipher = Aes256Gcm::new(&key);
        let mut nonce_bytes = [0_u8; NONCE_LEN];
        getrandom::fill(&mut nonce_bytes)
            .map_err(|error| format!("无法生成密码加密随机数: {error}"))?;
        let ciphertext = cipher
            .encrypt(
                &Nonce::from(nonce_bytes),
                Payload {
                    msg: plaintext.as_bytes(),
                    aad: AAD,
                },
            )
            .map_err(|_| "RDP 密码加密失败".to_owned())?;
        let mut payload = Vec::with_capacity(NONCE_LEN + ciphertext.len());
        payload.extend_from_slice(&nonce_bytes);
        payload.extend_from_slice(&ciphertext);
        Ok(STANDARD.encode(payload))
    }

    pub fn decrypt(&self, encoded: &str) -> Result<Zeroizing<String>, String> {
        let payload = STANDARD
            .decode(encoded)
            .map_err(|_| "数据库中的 RDP 密码格式无效".to_owned())?;
        if payload.len() <= NONCE_LEN {
            return Err("数据库中的 RDP 密码数据不完整".into());
        }
        let (nonce, ciphertext) = payload.split_at(NONCE_LEN);
        let nonce: [u8; NONCE_LEN] = nonce
            .try_into()
            .map_err(|_| "数据库中的 RDP 密码随机数无效".to_owned())?;
        let key = Key::<Aes256Gcm>::from(self.key);
        let cipher = Aes256Gcm::new(&key);
        let plaintext = cipher
            .decrypt(
                &Nonce::from(nonce),
                Payload {
                    msg: ciphertext,
                    aad: AAD,
                },
            )
            .map_err(|_| "RDP 密码解密失败，密钥可能已损坏".to_owned())?;
        let plaintext =
            String::from_utf8(plaintext).map_err(|_| "RDP 密码内容编码无效".to_owned())?;
        Ok(Zeroizing::new(plaintext))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn encrypted_password_round_trips_and_detects_tampering() {
        let vault = PasswordVault::from_bytes([7_u8; 32]);
        let encrypted = vault.encrypt("S3cret-密码").unwrap();
        assert_ne!(encrypted, "S3cret-密码");
        assert!(!encrypted.contains("S3cret"));
        assert_eq!(&*vault.decrypt(&encrypted).unwrap(), "S3cret-密码");
        assert_ne!(vault.encrypt("S3cret-密码").unwrap(), encrypted);

        let mut raw = STANDARD.decode(&encrypted).unwrap();
        let last = raw.len() - 1;
        raw[last] ^= 1;
        assert!(vault.decrypt(&STANDARD.encode(raw)).is_err());
    }

    #[test]
    fn key_file_is_created_once_and_reused() {
        let dir = tempfile::tempdir().unwrap();
        let first = PasswordVault::load_or_create(dir.path()).unwrap();
        let ciphertext = first.encrypt("persisted").unwrap();
        let second = PasswordVault::load_or_create(dir.path()).unwrap();
        assert_eq!(&*second.decrypt(&ciphertext).unwrap(), "persisted");
        assert_eq!(
            fs::read_dir(dir.path()).unwrap().count(),
            1,
            "only the vault key file should be created"
        );
    }
}
