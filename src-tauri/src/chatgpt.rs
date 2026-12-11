use crate::config::Result;

#[cfg(target_os = "macos")]
pub async fn restart() -> Result<()> {
    tauri::async_runtime::spawn_blocking(|| objc2::rc::autoreleasepool(|_| restart_macos()))
        .await
        .map_err(|_| "无法重启 GPT，请重试。".to_string())?
}

#[cfg(target_os = "macos")]
fn restart_macos() -> Result<()> {
    use objc2_app_kit::NSRunningApplication;
    use objc2_foundation::NSString;
    use std::{
        process::Command,
        thread,
        time::{Duration, Instant},
    };

    const BUNDLE_IDS: [&str; 2] = ["com.openai.chatgpt", "com.openai.codex"];
    let open = || {
        let mut command = Command::new("/usr/bin/open");
        command.stderr(std::process::Stdio::null());
        command
    };
    for id in BUNDLE_IDS {
        let running =
            NSRunningApplication::runningApplicationsWithBundleIdentifier(&NSString::from_str(id))
                .to_vec();
        if running.is_empty() {
            continue;
        }
        let bundle = running[0].bundleURL().and_then(|url| url.to_file_path());
        let processes: Vec<_> = running
            .iter()
            .map(|application| application.processIdentifier())
            .filter(|pid| *pid > 0)
            .collect();
        let deadline = Instant::now() + Duration::from_secs(8);
        for application in &running {
            application.terminate();
        }
        while processes.iter().copied().any(macos_process_exists) {
            if Instant::now() >= deadline {
                return Err("GPT 未退出，请退出 GPT 后重试。".into());
            }
            thread::sleep(Duration::from_millis(100));
        }
        let mut command = open();
        if let Some(bundle) = bundle {
            command.arg(bundle);
        } else {
            command.args(["-b", id]);
        }
        return if command.status().is_ok_and(|status| status.success()) {
            Ok(())
        } else {
            Err("无法重新打开 GPT，请重试。".into())
        };
    }
    for id in BUNDLE_IDS {
        if open()
            .args(["-b", id])
            .status()
            .is_ok_and(|status| status.success())
        {
            return Ok(());
        }
    }
    Err("无法打开 GPT，请检查 ChatGPT 桌面版是否已安装。".into())
}

#[cfg(target_os = "macos")]
fn macos_process_exists(pid: libc::pid_t) -> bool {
    // AppKit's cached termination state may lag on a background thread.
    // SAFETY: Signal zero only checks whether the positive PID exists.
    let result = unsafe { libc::kill(pid, 0) };
    result == 0 || std::io::Error::last_os_error().raw_os_error() != Some(libc::ESRCH)
}

#[cfg(windows)]
pub async fn restart() -> Result<()> {
    use std::{path::PathBuf, time::Duration};

    let powershell = std::env::var_os("SystemRoot")
        .map(PathBuf::from)
        .ok_or("无法定位 Windows 系统目录。")?
        .join("System32/WindowsPowerShell/v1.0/powershell.exe");
    let mut command = tokio::process::Command::new(powershell);
    command
        .args([
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            include_str!("restart_chatgpt.ps1"),
        ])
        .creation_flags(0x0800_0000)
        .kill_on_drop(true);
    let status = tokio::time::timeout(Duration::from_secs(25), command.status())
        .await
        .map_err(|_| "重启 GPT 超时，请重试。")?
        .map_err(|_| "无法重启 GPT，请重试。")?;
    match status.code() {
        Some(0) => Ok(()),
        Some(2) => Err("未找到 ChatGPT 桌面版，请检查安装。".into()),
        Some(3) => Err("GPT 未退出，请退出 GPT 后重试。".into()),
        _ => Err("无法重新打开 GPT，请重试。".into()),
    }
}

#[cfg(not(any(target_os = "macos", windows)))]
pub async fn restart() -> Result<()> {
    Err("当前系统暂不支持重启 GPT。".into())
}
