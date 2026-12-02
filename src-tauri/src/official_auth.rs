use crate::{config, versions};
use serde::Serialize;
use serde_json::Value;
use std::{fs::File, io::Read, path::Path, process::Stdio, time::Duration};
use tokio::{process::Command, sync::watch, time::timeout};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Status {
    Chatgpt,
    ApiKey,
    Missing,
}

fn read_auth(config_file: &Path) -> Option<Value> {
    let file = File::open(config_file.parent()?.join("auth.json")).ok()?;
    if !file.metadata().is_ok_and(|meta| meta.is_file()) {
        return None;
    }
    const MAX_BYTES: u64 = 1024 * 1024;
    let mut bytes = Vec::new();
    file.take(MAX_BYTES + 1).read_to_end(&mut bytes).ok()?;
    if bytes.len() as u64 > MAX_BYTES {
        return None;
    }
    serde_json::from_slice(&bytes).ok()
}

// Presence check only: credentials never leave the backend and are not refreshed.
pub fn detected(config_file: &Path) -> bool {
    read_auth(config_file).is_some_and(|auth| has_official_credentials(&auth))
}

fn has_official_credentials(auth: &Value) -> bool {
    let present = |value: &Value| value.as_str().is_some_and(|text| !text.trim().is_empty());
    let tokens = &auth["tokens"];
    match auth["auth_mode"].as_str() {
        None if present(&auth["OPENAI_API_KEY"]) => false,
        None | Some("chatgpt") => {
            present(&tokens["id_token"])
                && present(&tokens["access_token"])
                && present(&tokens["refresh_token"])
        }
        Some("chatgptAuthTokens") => {
            present(&tokens["access_token"])
                && (present(&tokens["id_token"]) || present(&tokens["account_id"]))
        }
        Some("personalAccessToken") => present(&auth["personal_access_token"]),
        _ => false,
    }
}

fn file_status(config_file: &Path) -> Status {
    let Some(auth) = read_auth(config_file) else {
        return Status::Missing;
    };
    match auth["auth_mode"].as_str() {
        Some("apikey") => Status::ApiKey,
        None if auth["OPENAI_API_KEY"]
            .as_str()
            .is_some_and(|key| !key.trim().is_empty()) =>
        {
            Status::ApiKey
        }
        None | Some("chatgpt" | "chatgptAuthTokens") if has_official_credentials(&auth) => {
            Status::Chatgpt
        }
        _ => Status::Missing,
    }
}

fn login_command(runtime: &Path, file: &Path) -> config::Result<Command> {
    let home = file.parent().ok_or("无法定位 Codex 配置目录。")?;
    let mut command = Command::new(runtime);
    if let Some(profile) = file
        .file_name()
        .and_then(|name| name.to_str())
        .and_then(|name| name.strip_suffix(".config.toml"))
    {
        command.args(["--profile", profile]);
    }
    command
        .arg("login")
        .env("CODEX_HOME", home)
        .stdin(Stdio::null())
        .kill_on_drop(true);
    #[cfg(windows)]
    command.creation_flags(0x08000000);
    Ok(command)
}

pub(crate) async fn status(file: &Path, test_mode: bool) -> (Status, bool) {
    let fallback = file_status(file);
    if test_mode {
        return (fallback, false);
    }
    let Some(runtime) = versions::login_runtime().await else {
        return (fallback, false);
    };
    let status = cli_status(&runtime, file).await.unwrap_or(fallback);
    (status, true)
}

async fn cli_status(runtime: &Path, file: &Path) -> Option<Status> {
    let output = timeout(
        Duration::from_secs(8),
        login_command(runtime, file).ok()?.arg("status").output(),
    )
    .await
    .ok()?
    .ok()?;
    // Codex can show a masked key in its output. Keep all subprocess output in this function.
    for bytes in [&output.stderr, &output.stdout] {
        for line in String::from_utf8_lossy(bytes).lines().map(str::trim) {
            if output.status.success() && line == "Logged in using ChatGPT" {
                return Some(Status::Chatgpt);
            }
            if line.starts_with("API key configured")
                || line.starts_with("Logged in using an API key")
            {
                return Some(Status::ApiKey);
            }
            if line.eq_ignore_ascii_case("Not logged in") || line.starts_with("Logged in using ") {
                return Some(Status::Missing);
            }
        }
    }
    None
}

pub(crate) async fn login(file: &Path, mut cancel: watch::Receiver<bool>) -> config::Result<bool> {
    let runtime = tokio::select! {
        biased;
        _ = cancel.changed() => return Ok(false),
        runtime = versions::login_runtime() => runtime,
    }
    .ok_or("找不到支持登录的 Codex。请在官方桌面版登录后重新检测。")?;
    let home = file.parent().ok_or("无法定位 Codex 配置目录。")?;
    if !home.exists() {
        config::private_dir(home)?;
    }
    let mut child = login_command(&runtime, file)?
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|_| "无法启动 Codex 登录。请在官方桌面版登录后重新检测。".to_string())?;
    let result = tokio::select! {
        biased;
        _ = cancel.changed() => {
            let _ = child.kill().await;
            return Ok(false);
        }
        result = timeout(Duration::from_secs(600), child.wait()) => result,
    };
    match result {
        Ok(Ok(status)) if status.success() => Ok(true),
        Ok(_) => Err("Codex 登录未完成。请重试，或在官方桌面版登录后重新检测。".into()),
        Err(_) => Err("等待 Codex 登录超时，请重试。".into()),
    }
}

pub(crate) async fn open_desktop() -> config::Result<()> {
    #[cfg(target_os = "macos")]
    for id in ["com.openai.codex", "com.openai.chatgpt"] {
        if versions::command(Path::new("/usr/bin/open"), &["-b", id])
            .await
            .is_ok()
        {
            return Ok(());
        }
    }
    #[cfg(windows)]
    {
        let script = r#"
            $ErrorActionPreference = 'Stop'
            $app = Get-StartApps | Where-Object { $_.AppID -match '^OpenAI\.(Codex|ChatGPT)_[^!]+!' } |
                Sort-Object -Property AppID -Descending | Select-Object -First 1
            if ($app) {
                Start-Process explorer.exe -ArgumentList ('shell:AppsFolder\' + $app.AppID)
                exit 0
            }
            foreach ($name in @('Codex','ChatGPT')) {
                $file = Join-Path $env:LOCALAPPDATA "Programs\$name\$name.exe"
                if (Test-Path -LiteralPath $file -PathType Leaf) {
                    Start-Process -FilePath $file
                    exit 0
                }
            }
            exit 1
        "#;
        if versions::command(
            Path::new("powershell.exe"),
            &["-NoProfile", "-NonInteractive", "-Command", script],
        )
        .await
        .is_ok()
        {
            return Ok(());
        }
    }
    Err("无法自动打开官方桌面版，请手动打开并登录 ChatGPT。".into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::fs;

    #[test]
    fn existing_api_key_is_reported_without_mutating_the_auth_file() {
        let root = tempfile::tempdir().unwrap();
        let config = root.path().join("config.toml");
        let auth = root.path().join("auth.json");
        for bytes in [
            r#"{"auth_mode":"apikey","OPENAI_API_KEY":"fixture"}"#,
            r#"{"OPENAI_API_KEY":"fixture"}"#,
        ] {
            fs::write(&auth, bytes).unwrap();
            assert_eq!(file_status(&config), Status::ApiKey);
            assert_eq!(fs::read_to_string(&auth).unwrap(), bytes);
        }
    }

    #[test]
    fn detects_official_credentials_in_the_selected_config_directory_without_writes() {
        let root = tempfile::tempdir().unwrap();
        let first = root.path().join("first");
        let second = root.path().join("second");
        fs::create_dir(&first).unwrap();
        fs::create_dir(&second).unwrap();
        let tokens = json!({"id_token":"fixture-id", "access_token":"fixture-access", "refresh_token":"fixture-refresh"});
        for mode in [Value::Null, json!("chatgpt"), json!("chatgptAuthTokens")] {
            let bytes = serde_json::to_vec(&json!({"auth_mode":mode, "tokens":tokens})).unwrap();
            fs::write(first.join("auth.json"), &bytes).unwrap();
            assert!(detected(&first.join("config.toml")));
            assert!(!detected(&second.join("config.toml")));
            assert_eq!(fs::read(first.join("auth.json")).unwrap(), bytes);
            assert!(!first.join("config.toml").exists());
        }
    }

    #[test]
    fn missing_invalid_empty_or_api_only_auth_does_not_count_as_official_login() {
        let root = tempfile::tempdir().unwrap();
        let config = root.path().join("config.toml");
        let auth = root.path().join("auth.json");
        assert!(!detected(&config));
        for bytes in [
            "",
            "not json",
            "null",
            "{}",
            r#"{"OPENAI_API_KEY":"fixture-api-key"}"#,
            r#"{"auth_mode":"chatgpt","tokens":{}}"#,
            r#"{"tokens":{"id_token":"id","access_token":" ","refresh_token":"refresh"}}"#,
            r#"{"tokens":{"access_token":"access","refresh_token":"refresh"}}"#,
            r#"{"auth_mode":"apikey","tokens":{"id_token":"id","access_token":"access","refresh_token":"refresh"}}"#,
        ] {
            fs::write(&auth, bytes).unwrap();
            assert!(!detected(&config));
            assert_eq!(fs::read_to_string(&auth).unwrap(), bytes);
        }
        fs::write(&auth, vec![b' '; 1024 * 1024 + 1]).unwrap();
        assert!(!detected(&config));
        fs::remove_file(&auth).unwrap();
        fs::create_dir(&auth).unwrap();
        assert!(!detected(&config));
    }
}
