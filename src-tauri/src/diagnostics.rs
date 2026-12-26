use crate::config::Result;
use serde::{Deserialize, Serialize};
use std::path::Path;

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Report {
    schema_version: u32,
    has_dot_env_proxy: bool,
    checks: Vec<Check>,
    repair_targets: Vec<RepairTarget>,
    #[serde(skip_deserializing)]
    pub repair_id: Option<String>,
    #[serde(default)]
    configurations: Vec<Configuration>,
}
#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct RepairTarget {
    source: String,
    name: String,
    value: String,
    line: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    target: Option<String>,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct RepairResult {
    commented: usize,
    removed: Vec<String>,
    failed: usize,
    #[serde(default)]
    added: bool,
}

#[derive(Clone, Copy, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum RepairKind {
    Proxy,
    CliPath,
}

// Only the chosen category and a one-use id come from the webview. Paths and values
// for the repair come from the last native scan.
#[derive(Default)]
pub struct PendingRepair(Option<(String, Vec<RepairTarget>)>);

impl PendingRepair {
    pub fn record(&mut self, report: &mut Report) {
        self.0 = None;
        report.repair_id = None;
        if !report.repair_targets.is_empty() {
            let id = uuid::Uuid::new_v4().to_string();
            report.repair_id = Some(id.clone());
            self.0 = Some((id, report.repair_targets.clone()));
        }
    }

    pub fn take(&mut self, id: &str, kind: RepairKind) -> Result<RepairPlan> {
        let Some((_, mut targets)) = self.0.take_if(|(pending, _)| pending == id) else {
            return Err("排查结果已失效，请重新排查。".into());
        };
        targets.retain(|target| (target.name == "CODEX_CLI_PATH") == (kind == RepairKind::CliPath));
        if targets.is_empty() {
            return Err("没有匹配的修复项目，请重新排查。".into());
        }
        Ok(RepairPlan(targets))
    }
}

pub struct RepairPlan(Vec<RepairTarget>);

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Configuration {
    source: String,
    content: String,
}

// Preserve the configuration and its formatting; redact credential values only.
#[cfg(any(windows, test))]
fn report_config(bytes: &[u8]) -> Result<String> {
    crate::redact::preview(bytes)
}

#[cfg(windows)]
fn configuration_snapshot(path: &Path, source: &str) -> Configuration {
    let content = (|| {
        use std::io::Read;
        let mut bytes = Vec::new();
        std::fs::File::open(path)
            .map_err(|_| "配置文件不存在或无法读取，未附加原文。".to_string())?
            .take(1048577)
            .read_to_end(&mut bytes)
            .map_err(|_| "配置读取失败，未附加原文。".to_string())?;
        if bytes.len() > 1048576 {
            return Err("配置超过 1 MB，未附加原文。".into());
        }
        report_config(&bytes)
    })()
    .unwrap_or_else(|_| "配置无法读取或解析，未附加原文。".into());
    Configuration {
        source: source.into(),
        content,
    }
}
#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Check {
    name: String,
    status: String,
    detail: String,
}

#[cfg(windows)]
fn prepare_script(source: &str) -> Result<tempfile::TempPath> {
    use std::io::Write;
    let mut script = tempfile::Builder::new()
        .prefix("codexbei-diagnostics-")
        .suffix(".ps1")
        .tempfile()
        .map_err(|_| "无法准备排查脚本。".to_string())?;
    // Windows PowerShell 5.1 needs a BOM to decode Chinese source correctly.
    script
        .write_all(b"\xef\xbb\xbf")
        .and_then(|_| script.write_all(source.trim_start_matches('\u{feff}').as_bytes()))
        .map_err(|_| "无法准备排查脚本。".to_string())?;
    // PowerShell cannot open the script while a writable handle is held on
    // Windows. Close the file but retain automatic cleanup of its path.
    Ok(script.into_temp_path())
}

#[cfg(windows)]
enum Action<'a> {
    Scan(&'a str, &'a Path),
    Repair(&'a [RepairTarget]),
}

#[cfg(windows)]
async fn invoke_script(action: Action<'_>) -> Result<Vec<u8>> {
    use std::process::Stdio;
    use tokio::io::AsyncReadExt;
    let source = include_str!("../../scripts/windows-diagnostics.ps1");
    let script = prepare_script(source)?;
    let powershell = std::env::var_os("SystemRoot")
        .map(std::path::PathBuf::from)
        .ok_or_else(|| "无法定位 Windows 系统目录。".to_string())?
        .join("System32/WindowsPowerShell/v1.0/powershell.exe");
    let mut command = tokio::process::Command::new(powershell);
    command
        .args([
            "-NoProfile",
            "-NonInteractive",
            "-ExecutionPolicy",
            "Bypass",
            "-File",
        ])
        .arg(&script);
    match action {
        Action::Scan(base_url, config_path) => {
            command
                .arg("-BaseUrl")
                .arg(base_url)
                .arg("-ConfigPath")
                .arg(config_path);
        }
        Action::Repair(targets) => {
            let json =
                serde_json::to_string(targets).map_err(|_| "无法读取修复清单。".to_string())?;
            command
                .arg("-Repair")
                .env("CODEXBEI_DIAGNOSTIC_REPAIR", json);
        }
    }
    let mut child = command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .creation_flags(0x08000000)
        .kill_on_drop(true)
        .spawn()
        .map_err(|_| "无法启动 Windows 排查；请检查 PowerShell 是否被系统策略禁用。".to_string())?;
    let output = tokio::time::timeout(std::time::Duration::from_secs(55), async {
        let mut bytes = Vec::new();
        child
            .stdout
            .take()
            .ok_or(())?
            .take(131073)
            .read_to_end(&mut bytes)
            .await
            .map_err(|_| ())?;
        if bytes.len() > 131072 || !child.wait().await.map_err(|_| ())?.success() {
            return Err(());
        }
        Ok(bytes)
    })
    .await
    .map_err(|_| "排查超过 55 秒，已停止；请检查 PowerShell 或安全软件限制。".to_string())?
    .map_err(|_| "排查未完成；请检查 PowerShell 或安全软件限制。".to_string())?;
    Ok(output)
}

pub async fn repair(plan: RepairPlan) -> Result<RepairResult> {
    #[cfg(not(windows))]
    {
        let _ = plan.0;
        Err("诊断修复仅支持 Windows。".into())
    }
    #[cfg(windows)]
    {
        let output = invoke_script(Action::Repair(&plan.0))
            .await
            .map_err(|_| "修复结果未确认，请重新排查。".to_string())?;
        let result: RepairResult = serde_json::from_slice(&output)
            .map_err(|_| "无法读取修复结果，请重新排查。".to_string())?;
        // A child process cannot update its parent. Drop only matching copies
        // of user variables whose removal was confirmed by PowerShell.
        for target in plan.0 {
            if target.source == "user"
                && result.removed.contains(&target.name)
                && std::env::var(&target.name).as_ref() == Ok(&target.value)
            {
                std::env::remove_var(&target.name);
            }
        }
        Ok(result)
    }
}

#[cfg(any(windows, test))]
pub(crate) fn comparable_config_path(path: &str) -> std::borrow::Cow<'_, str> {
    // Only drive and UNC paths have an equivalent spelling without the prefix.
    if let Some(unc) = path.strip_prefix(r"\\?\UNC\") {
        return format!(r"\\{unc}").into();
    }
    if let Some(drive) = path.strip_prefix(r"\\?\") {
        if matches!(drive.as_bytes(), [letter, b':', b'\\', ..] if letter.is_ascii_alphabetic()) {
            return drive.into();
        }
    }
    path.into()
}

#[cfg(any(windows, test))]
fn same_config_path(selected: &Path, default: &Path) -> bool {
    // The store canonicalizes the parent even before config.toml exists.
    selected == default
        || matches!(
            (selected.to_str(), default.to_str()),
            (Some(left), Some(right))
                if comparable_config_path(left).eq_ignore_ascii_case(&comparable_config_path(right))
        )
        || matches!(
            (selected.canonicalize(), default.canonicalize()),
            (Ok(left), Ok(right)) if left == right
        )
}

pub async fn run(base_url: &str, config_path: &Path) -> Result<Report> {
    let base_url = crate::config::endpoint(base_url)?;
    #[cfg(not(windows))]
    {
        let _ = (base_url, config_path);
        Err("快速排查仅支持 Windows。".into())
    }
    #[cfg(windows)]
    {
        let default_path = std::env::var_os("CODEX_HOME")
            .filter(|p| !p.is_empty())
            .map(std::path::PathBuf::from)
            .or_else(|| dirs::home_dir().map(|p| p.join(".codex")))
            .map(|p| p.join("config.toml"));
        let same_default = default_path
            .as_deref()
            .filter(|path| same_config_path(config_path, path));
        let output =
            invoke_script(Action::Scan(&base_url, same_default.unwrap_or(config_path))).await?;
        let mut report: Report =
            serde_json::from_slice(&output).map_err(|_| "无法读取排查报告。".to_string())?;
        report.configurations.push(configuration_snapshot(
            config_path,
            "CodexBei 当前选择的已保存配置",
        ));
        if let Some(path) = default_path.as_deref().filter(|_| same_default.is_none()) {
            report.configurations.push(configuration_snapshot(
                path,
                "当前进程 CODEX_HOME 下的默认配置",
            ));
        }
        Ok(report)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extended_config_paths_match_without_requiring_the_file_to_exist() {
        for (extended, plain) in [
            (
                r"\\?\D:\workspace\.codex\config.toml",
                r"D:\workspace\.codex\config.toml",
            ),
            (
                r"\\?\UNC\server\share\.codex\config.toml",
                r"\\server\share\.codex\config.toml",
            ),
        ] {
            assert!(same_config_path(Path::new(extended), Path::new(plain)));
            assert!(same_config_path(Path::new(plain), Path::new(extended)));
        }
        assert_eq!(
            comparable_config_path(r"\\?\Volume{abc}\config.toml"),
            r"\\?\Volume{abc}\config.toml"
        );
    }

    #[test]
    fn canonical_and_default_paths_share_one_config_but_missing_files_do_not() {
        let directory = tempfile::tempdir().unwrap();
        let config = directory.path().join("config.toml");
        std::fs::write(&config, "").unwrap();
        let nested = directory.path().join("nested");
        std::fs::create_dir(&nested).unwrap();
        assert!(same_config_path(
            &config.canonicalize().unwrap(),
            &nested.join("../config.toml")
        ));
        assert!(!same_config_path(&nested.join("a"), &nested.join("b")));
        let other = nested.join("config.toml");
        std::fs::write(&other, "").unwrap();
        assert!(!same_config_path(&config, &other));
    }

    #[test]
    fn verified_proxy_plan_keeps_the_scanned_endpoint_and_reads_the_repair_result() {
        let target = serde_json::json!({
            "source": "addDotEnv", "name": "HTTPS_PROXY", "line": 0,
            "value": "http://127.0.0.1:10808", "target": "https://example.invalid/v1/models"
        });
        let mut report: Report = serde_json::from_value(serde_json::json!({
            "schemaVersion": 1, "hasDotEnvProxy": false, "checks": [],
            "repairTargets": [target]
        }))
        .unwrap();
        let mut pending = PendingRepair::default();
        pending.record(&mut report);
        let id = report.repair_id.unwrap();
        let plan = pending.take(&id, RepairKind::Proxy).unwrap();
        assert_eq!(
            serde_json::to_value(plan.0).unwrap(),
            serde_json::json!([target])
        );
        assert!(pending.take(&id, RepairKind::Proxy).is_err());
        let result: RepairResult =
            serde_json::from_str(r#"{"commented":0,"removed":[],"failed":0,"added":true}"#)
                .unwrap();
        assert!(result.added);
    }

    #[test]
    fn mixed_scan_only_repairs_the_confirmed_category_once() {
        let mut report: Report = serde_json::from_value(serde_json::json!({
            "schemaVersion":1, "hasDotEnvProxy":false, "checks":[],
            "repairTargets":[
                {"source":"user","name":"HTTP_PROXY","value":"127.0.0.1:12450","line":0},
                {"source":"user","name":"CODEX_CLI_PATH","value":"D:/tools/codex-history-compat.exe","line":0}
            ]
        })).unwrap();
        let mut pending = PendingRepair::default();
        for (kind, name) in [
            (RepairKind::CliPath, "CODEX_CLI_PATH"),
            (RepairKind::Proxy, "HTTP_PROXY"),
        ] {
            pending.record(&mut report);
            let id = report.repair_id.as_deref().unwrap();
            let plan = pending.take(id, kind).unwrap();
            assert_eq!(plan.0.len(), 1);
            assert_eq!(plan.0[0].name, name);
            assert!(pending.take(id, RepairKind::Proxy).is_err());
        }
        report.repair_targets.pop();
        pending.record(&mut report);
        assert!(pending
            .take(report.repair_id.as_deref().unwrap(), RepairKind::CliPath)
            .is_err());
    }

    #[test]
    fn repair_requires_the_latest_nonempty_scan_and_is_single_use() {
        let mut report: Report = serde_json::from_value(serde_json::json!({
            "schemaVersion":1, "hasDotEnvProxy":false, "checks":[],
            "repairTargets":[{"source":"user","name":"HTTP_PROXY","value":"127.0.0.1:12450","line":0}]
        })).unwrap();
        let mut pending = PendingRepair::default();
        pending.record(&mut report);
        let first = report.repair_id.clone().unwrap();
        pending.record(&mut report);
        assert!(pending.take(&first, RepairKind::Proxy).is_err());
        let current = report.repair_id.clone().unwrap();
        assert_eq!(
            pending.take(&current, RepairKind::Proxy).unwrap().0.len(),
            1
        );
        assert!(pending.take(&current, RepairKind::Proxy).is_err());
        pending.record(&mut report);
        let last = report.repair_id.clone().unwrap();
        report.repair_targets.clear();
        pending.record(&mut report);
        assert!(pending.take(&last, RepairKind::Proxy).is_err());
    }

    #[cfg(windows)]
    #[test]
    fn native_diagnostics_returns_report_for_isolated_config() {
        let directory = tempfile::tempdir().unwrap();
        let config = directory.path().join("config.toml");
        std::fs::write(&config, "model = \"diagnostic-test\"\n").unwrap();
        let report = tauri::async_runtime::block_on(run("https://api.beiapi.top/v1", &config))
            .unwrap_or_else(|error| panic!("Native diagnostics failed: {error}"));
        assert_eq!(report.schema_version, 1);
        for name in ["本机 IPv6", "IPv6 直连复测", "CF 优选", "同 IP 域名对照"] {
            assert!(
                report.checks.iter().any(|check| check.name == name),
                "{name}"
            );
        }
        assert!(report.configurations[0].content.contains("diagnostic-test"));
    }

    #[cfg(windows)]
    #[test]
    fn powershell_reads_prepared_script_and_temp_path_is_cleaned_up() {
        use std::os::windows::process::CommandExt;
        let script = prepare_script("[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)\nWrite-Output '排查成功'").unwrap();
        let path = script.to_path_buf();
        let output = std::process::Command::new("powershell.exe")
            .args([
                "-NoProfile",
                "-NonInteractive",
                "-ExecutionPolicy",
                "Bypass",
                "-File",
            ])
            .arg(&script)
            .creation_flags(0x08000000)
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "PowerShell could not read the prepared script"
        );
        assert_eq!(String::from_utf8(output.stdout).unwrap().trim(), "排查成功");
        drop(script);
        assert!(!path.exists());
    }

    #[test]
    fn support_config_preserves_context_and_only_redacts_credentials() {
        let input = br#"# private-comment
model = "gpt-5.6-sol"
model_provider = "custom"
custom_note = "private-note"
[features]
api_key_model_discovery = true
[model_providers.custom]
base_url = "https://user:password@example.com/v1?token=private-query"
experimental_bearer_token = "sk-private-key"
wire_api = "responses"
supports_websockets = false
http_headers = { Authorization = "private-header", other = "private-other" }
[projects.'C:\Users\PRIVATE\work']
trust_level = "trusted"
[mcp_servers.private_server]
args = ["private-argument"]
"#;
        let result = report_config(input).unwrap();
        for hidden in [
            "sk-private-key",
            "private-header",
            "private-query",
            "user:password",
        ] {
            assert!(!result.contains(hidden), "leaked {hidden}");
        }
        assert!(result.contains("gpt-5.6-sol"));
        for retained in [
            "private-comment",
            "private-note",
            "PRIVATE",
            "private-argument",
            "private-other",
            "projects",
            "mcp_servers",
        ] {
            assert!(
                result.contains(retained),
                "lost diagnostic context: {retained}"
            );
        }
        assert!(result.contains("example.com/v1"));
        assert!(result.contains("supports_websockets = false"));
        assert!(result.contains("api_key_model_discovery = true"));
        let invalid_flag =
            report_config(b"[features]\napi_key_model_discovery = 'fixture-secret'").unwrap();
        assert!(!invalid_flag.contains("fixture-secret"));
        assert!(report_config(b"secret invalid TOML").is_err());
    }
}
