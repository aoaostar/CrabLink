const SERVICE_NAME: &str = "com.crablink.desktop.connection";

pub fn set(connection_id: &str, password: &str) -> Result<(), String> {
    keyring::Entry::new(SERVICE_NAME, connection_id)
        .map_err(|error| error.to_string())?
        .set_password(password)
        .map_err(|error| format!("无法保存系统凭据: {error}"))
}

pub fn get(connection_id: &str) -> Result<Option<String>, String> {
    let entry =
        keyring::Entry::new(SERVICE_NAME, connection_id).map_err(|error| error.to_string())?;
    match entry.get_password() {
        Ok(password) => Ok(Some(password)),
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(error) => Err(format!("无法读取系统凭据: {error}")),
    }
}

pub fn delete(connection_id: &str) -> Result<(), String> {
    let entry =
        keyring::Entry::new(SERVICE_NAME, connection_id).map_err(|error| error.to_string())?;
    match entry.delete_credential() {
        Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
        Err(error) => Err(format!("无法删除系统凭据: {error}")),
    }
}
