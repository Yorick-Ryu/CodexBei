#[cfg(target_os = "macos")]
mod macos;

use crate::config::Result;
#[cfg(any(target_os = "macos", windows))]
use crate::versions;
use serde_json::{json, Value};
use std::path::Path;
#[cfg(any(windows, test))]
use std::path::PathBuf;

#[cfg(windows)]
const NODE_MIRROR_VERSION: &str = "v22.14.0";
#[cfg(windows)]
const NODE_MIRROR_BASE: &str = "https://registry.npmmirror.com/-/binary/node";
#[cfg(windows)]
const NPM_REGISTRY_MIRROR: &str = "https://registry.npmmirror.com";

pub fn offline_installer_url() -> Option<&'static str> {
    match (std::env::consts::OS, std::env::consts::ARCH) {
        ("windows", "aarch64") => {
            Some("https://claude.ai/api/desktop/win32/arm64/offline/latest/redirect")
        }
        ("windows", "x86_64") => {
            Some("https://claude.ai/api/desktop/win32/x64/offline/latest/redirect")
        }
        _ => None,
    }
}

#[cfg(any(windows, test))]
fn runtime_cached(data: &Path, executable: &str) -> bool {
    let directories = |path: &Path| {
        std::fs::read_dir(path)
            .into_iter()
            .flatten()
            .filter_map(std::result::Result::ok)
            .filter(|entry| entry.file_type().is_ok_and(|kind| kind.is_dir()))
            .map(|entry| entry.path())
    };
    let has_binary = |path: &Path| {
        path.join(executable)
            .metadata()
            .is_ok_and(|metadata| metadata.is_file() && metadata.len() != 0)
    };
    directories(&data.join("claude-code")).any(|version| {
        has_binary(&version) || directories(&version).any(|build| has_binary(&build))
    })
}

#[cfg(any(windows, test))]
fn runtime_dir_incomplete(data: &Path, executable: &str) -> bool {
    let root = data.join("claude-code");
    root.is_dir() && !runtime_cached(data, executable)
}

#[cfg(any(windows, test))]
fn runtime_error(log: &Path) -> bool {
    use std::io::{Read, Seek, SeekFrom};
    // Offline packages can bundle the binary outside the user cache. Require
    // an explicit recent error (or an incomplete claude-code cache dir) before
    // treating an empty cache as missing.
    const LOG_TAIL_BYTES: u64 = 256 * 1024;
    let Ok(mut file) = std::fs::File::open(log) else {
        return false;
    };
    let Ok(length) = file.metadata().map(|metadata| metadata.len()) else {
        return false;
    };
    let offset = length.saturating_sub(LOG_TAIL_BYTES);
    if file.seek(SeekFrom::Start(offset)).is_err() {
        return false;
    }
    let mut bytes = Vec::new();
    if file.take(LOG_TAIL_BYTES).read_to_end(&mut bytes).is_err() {
        return false;
    }
    let cutoff = chrono::Local::now().naive_local() - chrono::TimeDelta::days(7);
    let contents = String::from_utf8_lossy(&bytes);
    contents
        .lines()
        .rev()
        .find_map(|line| {
            let timestamp =
                chrono::NaiveDateTime::parse_from_str(line.get(..19)?, "%Y-%m-%d %H:%M:%S").ok()?;
            if timestamp < cutoff {
                return None;
            }
            if line.contains("[CCD] Bundle verified")
                || line.contains("[CCD] Falling back to installed version")
            {
                return Some(false);
            }
            [
                "Host Claude Code binary not available",
                "Couldn't download Claude Code",
                "Couldn't install Claude Code",
                "Couldn't download Claude's workspace",
            ]
            .iter()
            .any(|message| line.contains(message))
            .then_some(true)
        })
        .unwrap_or(false)
}

#[cfg(any(windows, test))]
fn windows_third_party_dirs(local: &Path) -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    let mut push_unique = |path: PathBuf| {
        if !dirs.iter().any(|existing| existing == &path) {
            dirs.push(path);
        }
    };
    push_unique(local.join("Claude-3p"));
    if let Ok(entries) = std::fs::read_dir(local) {
        for entry in entries.filter_map(std::result::Result::ok) {
            let name = entry.file_name().to_string_lossy().into_owned();
            if name.starts_with("Claude") && name.contains("-3p") && entry.path().is_dir() {
                push_unique(entry.path());
            }
        }
    }
    let packages = local.join("Packages");
    let default_package = packages.join("Claude_pzs8sxrjxfjjc/LocalCache");
    push_unique(default_package.join("Local/Claude-3p"));
    push_unique(default_package.join("Roaming/Claude-3p"));
    if let Ok(entries) = std::fs::read_dir(&packages) {
        for entry in entries.filter_map(std::result::Result::ok) {
            let name = entry.file_name().to_string_lossy().into_owned();
            if name.starts_with("Claude_") && entry.path().is_dir() {
                let cache = entry.path().join("LocalCache");
                push_unique(cache.join("Local/Claude-3p"));
                push_unique(cache.join("Roaming/Claude-3p"));
            }
        }
    }
    dirs
}

#[cfg(any(windows, test))]
fn missing_runtime_in(dirs: &[PathBuf]) -> bool {
    !dirs.iter().any(|path| runtime_cached(path, "claude.exe"))
        && dirs.iter().any(|path| {
            runtime_error(&path.join("logs/main.log")) || runtime_dir_incomplete(path, "claude.exe")
        })
}

#[cfg(any(windows, test))]
fn install_runtime_binary(data: &Path, cli_exe: &Path, version: &str) -> Result<PathBuf> {
    let cc_root = data.join("claude-code");
    let existing_version = std::fs::read_dir(&cc_root)
        .ok()
        .into_iter()
        .flatten()
        .filter_map(std::result::Result::ok)
        .filter(|entry| entry.file_type().is_ok_and(|kind| kind.is_dir()))
        .max_by_key(|entry| {
            entry
                .metadata()
                .and_then(|meta| meta.modified())
                .unwrap_or(std::time::SystemTime::UNIX_EPOCH)
        })
        .map(|entry| entry.file_name().to_string_lossy().into_owned());
    let target_version = existing_version
        .filter(|name| !name.trim().is_empty())
        .unwrap_or_else(|| version.trim().to_string());
    let target_dir = cc_root.join(if target_version.is_empty() {
        "latest"
    } else {
        target_version.as_str()
    });
    std::fs::create_dir_all(&target_dir).map_err(|_| "无法创建 Claude Code 组件目录。")?;
    std::fs::copy(cli_exe, target_dir.join("claude.exe"))
        .map_err(|_| "无法写入 claude.exe 到 Claude 数据目录。")?;
    std::fs::write(target_dir.join(".verified"), b"").map_err(|_| "无法写入组件校验标记文件。")?;
    Ok(target_dir)
}

#[cfg(windows)]
fn missing_runtime() -> bool {
    std::env::var_os("LOCALAPPDATA").is_some_and(|local| {
        let dirs = windows_third_party_dirs(&PathBuf::from(local));
        missing_runtime_in(&dirs)
    })
}

#[cfg(not(any(windows, target_os = "macos")))]
fn missing_runtime() -> bool {
    false
}

#[cfg(any(target_os = "macos", test))]
fn macos_bundle_installed(bundle: &Path) -> bool {
    bundle.join("Contents/Info.plist").is_file() && bundle.join("Contents/MacOS/Claude").is_file()
}

#[cfg(any(windows, test))]
fn windows_directory_installed(directory: &Path) -> bool {
    let executable_exists =
        |path: &Path| path.join("Claude.exe").is_file() || path.join("claude.exe").is_file();
    if executable_exists(directory) {
        return true;
    }
    // Squirrel installs keep the application in a versioned child directory.
    std::fs::read_dir(directory).is_ok_and(|entries| {
        entries.filter_map(std::result::Result::ok).any(|entry| {
            entry.file_name().to_string_lossy().starts_with("app-")
                && executable_exists(&entry.path())
        })
    })
}

#[cfg(target_os = "macos")]
async fn installed() -> Result<bool> {
    let home = dirs::home_dir().ok_or("无法定位用户目录。")?;
    if [
        std::path::PathBuf::from("/Applications"),
        home.join("Applications"),
    ]
    .iter()
    .any(|root| macos_bundle_installed(&root.join("Claude.app")))
    {
        return Ok(true);
    }
    let found = versions::command(
        Path::new("/usr/bin/mdfind"),
        &["kMDItemCFBundleIdentifier == 'com.anthropic.claudefordesktop'"],
    )
    .await?;
    Ok(found
        .lines()
        .filter(|path| path.starts_with('/'))
        .take(50)
        .any(|path| {
            // A downloaded copy still on a mounted installer is not an installation.
            !path.starts_with("/Volumes/") && macos_bundle_installed(Path::new(path))
        }))
}

#[cfg(windows)]
async fn installed() -> Result<bool> {
    use std::path::PathBuf;
    let mut roots = Vec::new();
    if let Some(local) = std::env::var_os("LOCALAPPDATA") {
        let local = PathBuf::from(local);
        roots.extend([
            local.join("AnthropicClaude"),
            local.join("Claude"),
            local.join("Programs/Claude"),
        ]);
    }
    for variable in ["ProgramFiles", "ProgramW6432", "ProgramFiles(x86)"] {
        if let Some(root) = std::env::var_os(variable) {
            roots.push(PathBuf::from(root).join("Claude"));
        }
    }
    if roots.iter().any(|root| windows_directory_installed(root)) {
        return Ok(true);
    }
    let powershell = std::env::var_os("SystemRoot")
        .map(PathBuf::from)
        .ok_or("无法定位 Windows 系统目录。")?
        .join("System32/WindowsPowerShell/v1.0/powershell.exe");
    let script = r#"
$ErrorActionPreference = 'Stop'
try {
    foreach ($package in @(Get-AppxPackage -Name '*Claude*')) {
        if ($package.Status -ne 'Ok' -or -not $package.InstallLocation) { continue }
        $manifest = Get-AppxPackageManifest -Package $package.PackageFullName
        foreach ($app in @($manifest.Package.Applications.Application)) {
            if ($app.Executable -and (Test-Path -LiteralPath (Join-Path $package.InstallLocation $app.Executable) -PathType Leaf)) {
                Write-Output 'installed'
                exit 0
            }
        }
    }
    Write-Output 'missing'
} catch { exit 1 }
"#;
    let output = versions::command(
        &powershell,
        &["-NoProfile", "-NonInteractive", "-Command", script],
    )
    .await
    .map_err(|_| "无法检测 Claude 桌面版安装状态，请点击重新检测。".to_string())?;
    match output.trim() {
        "installed" => Ok(true),
        "missing" => Ok(false),
        _ => Err("无法检测 Claude 桌面版安装状态，请点击重新检测。".into()),
    }
}

#[cfg(not(any(target_os = "macos", windows)))]
async fn installed() -> Result<bool> {
    Err("Claude 桌面版配置暂支持 macOS 和 Windows。".into())
}

pub async fn inspect(test_root: Option<&Path>) -> Result<Value> {
    let detected = if let Some(root) = test_root {
        root.join("claude-desktop-installed").is_file()
    } else {
        installed().await?
    };
    #[cfg(target_os = "macos")]
    let cache = if detected && test_root.is_none() {
        macos::inspect(&macos::support()?)
    } else {
        macos::Cache::Unknown
    };
    #[cfg(target_os = "macos")]
    let (local_build, pending) = match &cache {
        macos::Cache::Local { version, build } => (Some(format!("{version}/{build}")), false),
        macos::Cache::Unknown if detected && test_root.is_none() => (None, true),
        _ => (None, false),
    };
    #[cfg(not(target_os = "macos"))]
    let (local_build, pending) = (None::<String>, false);
    let runtime_missing = detected
        && match test_root {
            Some(root) => root.join("claude-desktop-runtime-missing").is_file(),
            #[cfg(target_os = "macos")]
            None => local_build.is_some() || cache == macos::Cache::Missing,
            #[cfg(not(target_os = "macos"))]
            None => missing_runtime(),
        };
    Ok(json!({
        "installed": detected,
        "platform": std::env::consts::OS,
        "runtimeMissing": runtime_missing,
        "localRuntimeBuild": local_build,
        "runtimePending": pending,
    }))
}

#[cfg(windows)]
fn find_file_recursive(root: &Path, filename: &str) -> Option<PathBuf> {
    let entries = std::fs::read_dir(root).ok()?;
    let mut subdirs = Vec::new();
    for entry in entries.filter_map(std::result::Result::ok) {
        let path = entry.path();
        if entry.file_type().is_ok_and(|kind| kind.is_file()) {
            if entry
                .file_name()
                .to_string_lossy()
                .eq_ignore_ascii_case(filename)
            {
                return Some(path);
            }
        } else if entry.file_type().is_ok_and(|kind| kind.is_dir()) {
            subdirs.push(path);
        }
    }
    for dir in subdirs {
        if let Some(found) = find_file_recursive(&dir, filename) {
            return Some(found);
        }
    }
    None
}

#[cfg(windows)]
fn find_node_exe() -> Option<PathBuf> {
    let mut candidates = Vec::new();
    for variable in ["ProgramFiles", "ProgramW6432", "ProgramFiles(x86)"] {
        if let Some(root) = std::env::var_os(variable) {
            candidates.push(PathBuf::from(root).join("nodejs/node.exe"));
        }
    }
    if let Some(profile) = std::env::var_os("USERPROFILE") {
        let profile = PathBuf::from(profile);
        candidates.push(profile.join("scoop/shims/node.exe"));
        candidates.push(profile.join("nodejs/node.exe"));
    }
    if let Some(program_data) = std::env::var_os("ProgramData") {
        candidates.push(PathBuf::from(program_data).join("chocolatey/bin/node.exe"));
    }
    if let Some(local) = std::env::var_os("LOCALAPPDATA") {
        candidates.push(PathBuf::from(local).join("nodejs/node.exe"));
    }
    if let Some(path_env) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&path_env) {
            candidates.push(dir.join("node.exe"));
        }
    }
    candidates.into_iter().find(|path| path.is_file())
}

#[cfg(windows)]
async fn ensure_node_exe(cache_dir: &Path) -> Result<PathBuf> {
    if let Some(node) = find_node_exe() {
        return Ok(node);
    }
    let arch = if std::env::consts::ARCH == "aarch64" {
        "arm64"
    } else {
        "x64"
    };
    let filename = format!("node-{NODE_MIRROR_VERSION}-{arch}.msi");
    let url = format!("{NODE_MIRROR_BASE}/{NODE_MIRROR_VERSION}/{filename}");
    std::fs::create_dir_all(cache_dir).map_err(|_| "无法创建组件缓存目录。")?;
    let msi_path = cache_dir.join(&filename);
    let cached = msi_path
        .metadata()
        .is_ok_and(|meta| meta.is_file() && meta.len() >= 10 * 1024 * 1024);
    if !cached {
        let client = reqwest::Client::builder()
            .timeout(std::time::Duration::from_secs(180))
            .build()
            .map_err(|_| "无法初始化下载客户端。")?;
        let response = client
            .get(&url)
            .send()
            .await
            .map_err(|_| "无法从国内镜像下载 Node.js，请检查网络连接。")?;
        if !response.status().is_success() {
            return Err(format!(
                "Node.js 镜像下载失败（HTTP {}）。",
                response.status()
            ));
        }
        let bytes = response
            .bytes()
            .await
            .map_err(|_| "读取 Node.js 安装包失败，请重试。")?;
        if bytes.len() < 1024 * 1024 {
            return Err("下载的 Node.js 安装包不完整，请重试。".into());
        }
        std::fs::write(&msi_path, &bytes).map_err(|_| "无法保存 Node.js 安装包。")?;
    }
    let powershell = std::env::var_os("SystemRoot")
        .map(PathBuf::from)
        .ok_or("无法定位 Windows 系统目录。")?
        .join("System32/WindowsPowerShell/v1.0/powershell.exe");
    let escaped = msi_path.to_string_lossy().replace('\'', "''");
    let script = format!(
        "$p = Start-Process -FilePath 'msiexec.exe' -ArgumentList '/i','{escaped}','/qn','/norestart' -Verb RunAs -Wait -PassThru; exit $p.ExitCode"
    );
    let mut cmd = tokio::process::Command::new(&powershell);
    cmd.args(["-NoProfile", "-NonInteractive", "-Command", &script])
        .creation_flags(0x0800_0000);
    let status = cmd
        .status()
        .await
        .map_err(|_| "无法启动 Node.js 安装程序，请在管理员提示中点击“是”。")?;
    let code = status.code().unwrap_or(-1);
    if code != 0 && code != 3010 {
        let _ = std::fs::remove_file(&msi_path);
        return Err(format!("Node.js 安装未完成（退出码 {code}），请重试。"));
    }
    find_node_exe().ok_or_else(|| "Node.js 安装完成后未能定位 node.exe，请重试。".into())
}

#[cfg(windows)]
async fn install_claude_code_cli(
    node_exe: &Path,
    runtime_root: &Path,
) -> Result<(PathBuf, String)> {
    let node_dir = node_exe.parent().ok_or("无法确定 Node.js 安装目录。")?;
    let npm_cmd = {
        let beside = node_dir.join("npm.cmd");
        if beside.is_file() {
            beside
        } else {
            let roaming = std::env::var_os("APPDATA")
                .map(PathBuf::from)
                .ok_or("无法定位 APPDATA。")?;
            let fallback = roaming.join("npm/npm.cmd");
            if fallback.is_file() {
                fallback
            } else {
                return Err("未找到 npm.cmd，请确认 Node.js 安装完整。".into());
            }
        }
    };
    std::fs::create_dir_all(runtime_root).map_err(|_| "无法创建组件运行目录。")?;
    let current_path = std::env::var_os("PATH").unwrap_or_default();
    let mut path_entries = vec![node_dir.to_path_buf()];
    path_entries.extend(std::env::split_paths(&current_path));
    let merged_path = std::env::join_paths(path_entries).unwrap_or(current_path);

    let mut last_error = String::new();
    let mut succeeded = false;
    for attempt in 0..2 {
        let mut cmd = tokio::process::Command::new("cmd.exe");
        let npm_line = format!(
            "\"\"{}\" install --prefix \"{}\" --registry={} --no-audit --no-fund @anthropic-ai/claude-code\"",
            npm_cmd.to_string_lossy(),
            runtime_root.to_string_lossy(),
            NPM_REGISTRY_MIRROR
        );
        cmd.env("PATH", &merged_path)
            .args(["/c", &npm_line])
            .creation_flags(0x0800_0000);
        match cmd.output().await {
            Ok(output) if output.status.success() => {
                succeeded = true;
                break;
            }
            Ok(output) => {
                let stderr = String::from_utf8_lossy(&output.stderr);
                let stdout = String::from_utf8_lossy(&output.stdout);
                last_error = stderr
                    .lines()
                    .rev()
                    .find(|line| !line.trim().is_empty())
                    .or_else(|| stdout.lines().rev().find(|line| !line.trim().is_empty()))
                    .unwrap_or("npm 安装失败")
                    .trim()
                    .to_string();
                if attempt == 0 {
                    tokio::time::sleep(std::time::Duration::from_secs(2)).await;
                }
            }
            Err(_) => {
                last_error = "无法启动 npm 进程".into();
            }
        }
    }
    if !succeeded {
        return Err(format!(
            "通过国内镜像安装 Claude Code 组件失败：{last_error}"
        ));
    }

    let pkg_dir = runtime_root.join("node_modules/@anthropic-ai/claude-code");
    let direct = pkg_dir.join("bin/claude.exe");
    let cli_exe = if direct.is_file() {
        direct
    } else {
        find_file_recursive(&pkg_dir, "claude.exe")
            .or_else(|| {
                find_file_recursive(
                    &runtime_root.join("node_modules/@anthropic-ai"),
                    "claude.exe",
                )
            })
            .ok_or("组件已安装但未找到 claude.exe，请重试。")?
    };

    let version = std::fs::read_to_string(pkg_dir.join("package.json"))
        .ok()
        .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
        .and_then(|doc| doc["version"].as_str().map(str::to_owned))
        .filter(|v| !v.trim().is_empty())
        .unwrap_or_else(|| "latest".into());

    Ok((cli_exe, version))
}

#[cfg(windows)]
async fn detect_msix_package_family() -> Option<String> {
    let powershell = std::env::var_os("SystemRoot")
        .map(PathBuf::from)?
        .join("System32/WindowsPowerShell/v1.0/powershell.exe");
    let script = r#"
$ErrorActionPreference = 'SilentlyContinue'
$pkg = @(Get-AppxPackage -Name '*Claude*' | Where-Object { $_.Status -eq 'Ok' }) | Select-Object -First 1
if ($pkg -and $pkg.PackageFamilyName) { Write-Output $pkg.PackageFamilyName }
"#;
    versions::command(
        &powershell,
        &["-NoProfile", "-NonInteractive", "-Command", script],
    )
    .await
    .ok()
    .map(|out| out.trim().to_string())
    .filter(|pfn| !pfn.is_empty())
}

pub async fn repair_runtime(test_root: Option<&Path>) -> Result<Value> {
    if let Some(root) = test_root {
        let marker = root.join("claude-desktop-runtime-missing");
        if marker.is_file() {
            let _ = std::fs::remove_file(&marker);
        }
        return Ok(json!({
            "repaired": true,
            "version": "2.1.326",
            "targets": [root.join("Claude-3p/claude-code/2.1.326")],
        }));
    }

    #[cfg(windows)]
    {
        let local = std::env::var_os("LOCALAPPDATA")
            .map(PathBuf::from)
            .ok_or("无法定位 LOCALAPPDATA。")?;
        let app_data = local.join("CodexBei");
        let node_exe = ensure_node_exe(&app_data.join("cache")).await?;
        let (cli_exe, version) =
            install_claude_code_cli(&node_exe, &app_data.join("claude-code-runtime")).await?;

        let candidates = windows_third_party_dirs(&local);
        let mut target_roots: Vec<PathBuf> =
            candidates.into_iter().filter(|dir| dir.is_dir()).collect();
        if target_roots.is_empty() {
            if let Some(pfn) = detect_msix_package_family().await {
                target_roots.push(
                    local
                        .join("Packages")
                        .join(pfn)
                        .join("LocalCache/Local/Claude-3p"),
                );
            } else {
                target_roots.push(local.join("Claude-3p"));
            }
        }

        let mut installed_paths = Vec::new();
        for root in &target_roots {
            let dest = install_runtime_binary(root, &cli_exe, &version)?;
            installed_paths.push(dest.to_string_lossy().into_owned());
        }

        Ok(json!({
            "repaired": true,
            "version": version,
            "targets": installed_paths,
        }))
    }

    #[cfg(target_os = "macos")]
    {
        let base = macos::support()?;
        tokio::task::spawn_blocking(move || macos::repair(&base))
            .await
            .map_err(|_| "本地组件修复任务中断。".to_string())?
    }
    #[cfg(not(any(windows, target_os = "macos")))]
    {
        Err("当前系统不支持 Claude Code 组件修复。".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recognizes_cached_runtime_with_or_without_build_directory() {
        let dir = tempfile::tempdir().unwrap();
        let data = dir.path();
        let build = data.join("claude-code/2.1.326/c4434d650cb3");
        std::fs::create_dir_all(&build).unwrap();
        std::fs::write(build.join(".verified"), b"").unwrap();
        assert!(!runtime_cached(data, "claude.exe"));
        std::fs::write(build.join("claude.exe"), b"fixture").unwrap();
        assert!(runtime_cached(data, "claude.exe"));
        std::fs::rename(build.join("claude.exe"), build.join("../claude.exe")).unwrap();
        assert!(runtime_cached(data, "claude.exe"));
    }

    #[test]
    fn reports_recent_component_failure_until_a_recovery_event() {
        let dir = tempfile::tempdir().unwrap();
        let log = dir.path().join("main.log");
        assert!(!runtime_error(&log));
        let now = chrono::Local::now().format("%Y-%m-%d %H:%M:%S");
        let old = "2020-01-01 00:00:00 [error] Host Claude Code binary not available";
        std::fs::write(&log, old).unwrap();
        assert!(!runtime_error(&log));
        let failed = format!("{now} [error] Host Claude Code binary not available");
        std::fs::write(&log, &failed).unwrap();
        assert!(runtime_error(&log));
        let workspace_failed = format!("{now} [error] Couldn't download Claude's workspace");
        std::fs::write(&log, &workspace_failed).unwrap();
        assert!(runtime_error(&log));
        std::fs::write(
            &log,
            format!("{failed}\n{now} [info] [CCD] Bundle verified"),
        )
        .unwrap();
        assert!(!runtime_error(&log));
    }

    #[test]
    fn detects_missing_runtime_from_incomplete_dir_and_recovers_after_install() {
        let dir = tempfile::tempdir().unwrap();
        let local = dir.path();
        let data = local.join("Packages/Claude_custompkg/LocalCache/Local/Claude-3p");
        std::fs::create_dir_all(data.join("claude-code/2.1.400")).unwrap();
        let dirs = windows_third_party_dirs(local);
        assert!(dirs.iter().any(|candidate| candidate == &data));
        assert!(missing_runtime_in(&dirs));

        let fake_cli = local.join("source-claude.exe");
        std::fs::write(&fake_cli, b"binary-payload").unwrap();
        let dest = install_runtime_binary(&data, &fake_cli, "2.1.500").unwrap();
        assert_eq!(dest, data.join("claude-code/2.1.400"));
        assert!(dest.join("claude.exe").is_file());
        assert!(dest.join(".verified").is_file());
        assert!(!missing_runtime_in(&dirs));
    }

    #[test]
    fn configuration_directories_do_not_count_as_installed_apps() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("claude_desktop_config.json"), b"{}").unwrap();
        assert!(!macos_bundle_installed(dir.path()));
        assert!(!windows_directory_installed(dir.path()));
        let bundle = dir.path().join("Contents/MacOS");
        std::fs::create_dir_all(&bundle).unwrap();
        std::fs::write(bundle.join("Claude"), b"fixture").unwrap();
        assert!(!macos_bundle_installed(dir.path()));
        std::fs::write(dir.path().join("Contents/Info.plist"), b"fixture").unwrap();
        assert!(macos_bundle_installed(dir.path()));
    }

    #[test]
    fn windows_detects_classic_and_versioned_installations() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("Update.exe"), b"fixture").unwrap();
        assert!(!windows_directory_installed(dir.path()));
        let app = dir.path().join("app-1.0");
        std::fs::create_dir(&app).unwrap();
        std::fs::write(app.join("claude.exe"), b"fixture").unwrap();
        assert!(windows_directory_installed(dir.path()));
        std::fs::remove_dir_all(&app).unwrap();
        std::fs::write(dir.path().join("Claude.exe"), b"fixture").unwrap();
        assert!(windows_directory_installed(dir.path()));
    }
}
