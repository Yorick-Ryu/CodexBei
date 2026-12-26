mod chatgpt;
mod claude;
mod claude_desktop;
mod claude_desktop_installation;
mod config;
mod diagnostics;
mod editor;
#[cfg(target_os = "macos")]
mod macos_menu;
mod matching;
mod network;
mod official_auth;
mod providers;
mod quota;
mod redact;
mod templates;
mod versions;
#[cfg(windows)]
mod windows_installer;
use config::{CatalogAction, Connection, ModelChannel, Result, SetupTarget, Store, Tool};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    path::PathBuf,
    sync::Mutex,
    time::{Duration, Instant},
};
use tauri::{Emitter, Manager, State};
use tauri_plugin_deep_link::DeepLinkExt;
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
use tauri_plugin_updater::UpdaterExt;

const RELEASE_MIRROR: &str = "https://codexbei.xiaobeiapi.com";

fn mirrored_update_url(url: &reqwest::Url, version: &str) -> Option<reqwest::Url> {
    if url.query().is_some() || url.fragment().is_some() {
        return None;
    }
    let filename = match url.origin().ascii_serialization().as_str() {
        "https://codexbei.beiapi.top" | "https://codexbei.beiapi.cn" => {
            url.path().strip_prefix(&format!("/downloads/{version}/"))?
        }
        "https://github.com" => url.path().strip_prefix(&format!(
            "/Yorick-Ryu/CodexBei/releases/download/v{version}/"
        ))?,
        _ => return None,
    };
    if filename.is_empty()
        || !filename
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"._-".contains(&byte))
    {
        return None;
    }
    format!("{RELEASE_MIRROR}/downloads/{version}/{filename}")
        .parse()
        .ok()
}

fn register_update(webview: &tauri::Webview, update: tauri_plugin_updater::Update) -> Value {
    let mut metadata = json!({
        "currentVersion": update.current_version,
        "version": update.version,
        "body": update.body,
        "rawJson": update.raw_json,
    });
    metadata["rid"] = json!(webview.resources_table().add(update));
    metadata
}

#[tauri::command]
fn mirror_release_update(webview: tauri::Webview, rid: tauri::ResourceId) -> Option<Value> {
    let update = webview
        .resources_table()
        .get::<tauri_plugin_updater::Update>(rid)
        .ok()?;
    let download_url = mirrored_update_url(&update.download_url, &update.version)?;
    let mut mirrored = (*update).clone();
    mirrored.download_url = download_url;
    Some(register_update(&webview, mirrored))
}

#[tauri::command]
async fn check_mirror_update(
    webview: tauri::Webview,
) -> std::result::Result<Option<Value>, String> {
    check_update_endpoint(
        &webview,
        "https://codexbei.xiaobeiapi.com/updates/v1/{{target}}/{{arch}}/{{current_version}}",
        Duration::from_secs(5),
        None,
    )
    .await
}

#[tauri::command]
async fn check_github_update(
    webview: tauri::Webview,
    expected_version: Option<String>,
) -> std::result::Result<Option<Value>, String> {
    let endpoint = match expected_version.as_deref() {
        Some(version) if versions::valid_version(version) => {
            format!(
                "https://github.com/Yorick-Ryu/CodexBei/releases/download/v{version}/latest.json"
            )
        }
        Some(_) => return Err("Invalid update version".into()),
        None => {
            "https://github.com/Yorick-Ryu/CodexBei/releases/latest/download/latest.json".into()
        }
    };
    check_update_endpoint(
        &webview,
        &endpoint,
        Duration::from_secs(15),
        expected_version.as_deref(),
    )
    .await
}

async fn check_update_endpoint(
    webview: &tauri::Webview,
    endpoint: &str,
    timeout: Duration,
    expected_version: Option<&str>,
) -> std::result::Result<Option<Value>, String> {
    let updater = webview
        .updater_builder()
        .endpoints(vec![endpoint
            .parse()
            .map_err(|_| "Invalid update endpoint")?])
        .map_err(|err| err.to_string())?
        .timeout(timeout)
        .build()
        .map_err(|err| err.to_string())?;
    let Some(update) = updater.check().await.map_err(|err| err.to_string())? else {
        return Ok(None);
    };
    if expected_version.is_some_and(|expected| expected != update.version) {
        return Ok(None);
    }
    Ok(Some(register_update(webview, update)))
}

#[tauri::command]
async fn open_config_file(tool: Option<Tool>, state: State<'_, AppState>) -> Result<()> {
    let file = if tool == Some(Tool::Claude) {
        lock(&state.claude)?.file_for_editor()?
    } else {
        lock(&state.store)?.file_for_editor()?
    };
    editor::open(&file).await
}

#[tauri::command]
async fn windows_diagnostics(
    base_url: String,
    state: State<'_, AppState>,
) -> Result<diagnostics::Report> {
    let file = lock(&state.store)?.selected.clone();
    let mut report = diagnostics::run(&base_url, &file).await?;
    lock(&state.pending_repair)?.record(&mut report);
    Ok(report)
}

#[tauri::command]
async fn repair_windows_diagnostic(
    repair_id: String,
    kind: diagnostics::RepairKind,
    state: State<'_, AppState>,
) -> Result<diagnostics::RepairResult> {
    let plan = lock(&state.pending_repair)?.take(&repair_id, kind)?;
    diagnostics::repair(plan).await
}

#[tauri::command]
async fn open_chatgpt_installer(direct_download: Option<bool>) -> Result<()> {
    let _ = direct_download;
    #[cfg(windows)]
    {
        windows_installer::open(direct_download.unwrap_or(false)).await?;
    }
    #[cfg(target_os = "macos")]
    {
        #[cfg(target_arch = "aarch64")]
        let path = "/mirror/arm64/ChatGPT_aarch64.dmg";
        #[cfg(target_arch = "x86_64")]
        let path = "/mirror/x64/ChatGPT_x64.dmg";
        let preferred = format!("{RELEASE_MIRROR}{path}");
        let preferred_available = match network::client() {
            Ok(client) => client
                .get(&preferred)
                .header(reqwest::header::RANGE, "bytes=0-0")
                .timeout(Duration::from_secs(5))
                .send()
                .await
                .is_ok_and(|response| {
                    response.status().is_success()
                        && response
                            .headers()
                            .get(reqwest::header::CONTENT_TYPE)
                            .is_some_and(|content_type| {
                                content_type == "application/x-apple-diskimage"
                            })
                }),
            Err(_) => false,
        };
        let installer = if preferred_available {
            preferred
        } else {
            format!("https://codexbei.beiapi.top{path}")
        };
        open_download_page(&installer, "无法打开 ChatGPT 下载页面。")?;
    }
    #[cfg(not(any(windows, target_os = "macos")))]
    {
        return Err("当前系统暂不支持 ChatGPT 桌面版安装。".into());
    }
    Ok(())
}

#[tauri::command]
async fn restart_chatgpt(state: State<'_, AppState>) -> Result<()> {
    if state.test_mode {
        return Err("隔离测试模式下无法重启本机 GPT。".into());
    }
    chatgpt::restart().await
}

#[tauri::command]
fn open_claude_installer() -> Result<()> {
    open_download_page(
        "https://code.claude.com/docs/en/setup",
        "无法打开 Claude Code 安装指南。",
    )
}

#[tauri::command]
fn open_claude_desktop_installer() -> Result<()> {
    let url = match (std::env::consts::OS, std::env::consts::ARCH) {
        ("macos", _) => "https://claudeapp.agentsmirror.com/latest/mac",
        ("windows", "aarch64") => "https://claudeapp.agentsmirror.com/latest/win-arm64",
        ("windows", _) => "https://claudeapp.agentsmirror.com/latest/win-x64",
        _ => "https://claude.com/download",
    };
    open_download_page(
        url,
        &format!("无法打开 Claude 桌面版下载链接，请访问 {url}。"),
    )
}

#[tauri::command]
fn open_claude_desktop_offline_installer() -> Result<()> {
    let url = claude_desktop_installation::offline_installer_url()
        .ok_or("Claude 桌面版组件修复目前仅支持 Windows x64 和 ARM64。")?;
    open_download_page(
        url,
        &format!("无法打开 Claude 官方离线安装包，请访问 {url}。"),
    )
}

fn open_download_page(url: &str, error: &str) -> Result<()> {
    #[cfg(windows)]
    let mut command = {
        use std::os::windows::process::CommandExt;
        let mut command = std::process::Command::new("cmd");
        command
            .creation_flags(0x08000000)
            .args(["/C", "start", "", url]);
        command
    };
    #[cfg(target_os = "macos")]
    let mut command = {
        let mut command = std::process::Command::new("/usr/bin/open");
        command.arg(url);
        command
    };
    #[cfg(not(any(windows, target_os = "macos")))]
    let mut command = {
        let mut command = std::process::Command::new("xdg-open");
        command.arg(url);
        command
    };
    command.spawn().map_err(|_| error.to_string())?;
    Ok(())
}

#[tauri::command]
fn open_wallet() -> Result<()> {
    let url = "https://www.beiapi.cn/wallet";
    #[cfg(windows)]
    let mut command = {
        use std::os::windows::process::CommandExt;
        let mut command = std::process::Command::new("cmd");
        command
            .creation_flags(0x08000000)
            .args(["/C", "start", "", url]);
        command
    };
    #[cfg(target_os = "macos")]
    let mut command = {
        let mut command = std::process::Command::new("/usr/bin/open");
        command.arg(url);
        command
    };
    #[cfg(not(any(windows, target_os = "macos")))]
    let mut command = {
        let mut command = std::process::Command::new("xdg-open");
        command.arg(url);
        command
    };
    command
        .spawn()
        .map_err(|_| "无法打开充值页面。".to_string())?;
    Ok(())
}

struct Incoming {
    pending: Option<Result<(SetupTarget, Connection)>>,
    last: Option<(String, Instant)>,
    revision: u64,
}
struct AppState {
    pending_repair: Mutex<diagnostics::PendingRepair>,
    store: Mutex<Store>,
    official_login: Mutex<Option<tokio::sync::watch::Sender<bool>>>,
    claude: Mutex<claude::Store>,
    desktop_root: PathBuf,
    desktop_keys: Mutex<claude_desktop::KeyStore>,
    incoming: Mutex<Incoming>,
    service: tokio::sync::Mutex<matching::Service>,
    test_mode: bool,
}
fn desktop_store<'a>(
    state: &AppState,
    keys: &'a claude_desktop::KeyStore,
) -> Result<claude_desktop::Store<'a>> {
    let isolated = state.desktop_root.join("test-data");
    claude_desktop::Store::new(keys, state.test_mode.then_some(isolated.as_path()))
}
#[tauri::command]
async fn claude_desktop_installation(state: State<'_, AppState>) -> Result<Value> {
    let isolated = state.desktop_root.join("test-data");
    claude_desktop_installation::inspect(state.test_mode.then_some(isolated.as_path())).await
}

#[tauri::command]
async fn repair_claude_desktop_runtime(state: State<'_, AppState>) -> Result<Value> {
    let isolated = state.desktop_root.join("test-data");
    claude_desktop_installation::repair_runtime(state.test_mode.then_some(isolated.as_path())).await
}

#[tauri::command]
async fn claude_desktop_models(
    api_key: String,
    base_url: String,
    state: State<'_, AppState>,
) -> Result<Vec<String>> {
    let connection = {
        let keys = lock(&state.desktop_keys)?;
        desktop_store(&state, &keys)?.credentials(&api_key, &base_url)?
    };
    claude::models(connection).await
}
#[tauri::command]
async fn claude_desktop_status(state: State<'_, AppState>) -> Result<Value> {
    let keys = lock(&state.desktop_keys)?;
    desktop_store(&state, &keys)?.inspect()
}
#[tauri::command]
async fn configure_claude_desktop(
    connection: Connection,
    options: Option<claude_desktop::Options>,
    state: State<'_, AppState>,
) -> Result<Value> {
    let keys = lock(&state.desktop_keys)?;
    let store = desktop_store(&state, &keys)?;
    store.apply(&connection, &options.unwrap_or_default())?;
    store.inspect()
}
fn lock<T>(m: &Mutex<T>) -> Result<std::sync::MutexGuard<'_, T>> {
    m.lock().map_err(|_| "操作未完成，请重新打开应用。".into())
}
fn receive(app: &tauri::AppHandle, text: &str) {
    let state = app.state::<AppState>();
    #[cfg(debug_assertions)]
    let normalized = if state.test_mode {
        text.replacen("codexbei-test:", "codexbei:", 1)
    } else {
        text.to_owned()
    };
    #[cfg(debug_assertions)]
    let text = normalized.as_str();
    if let Ok(mut incoming) = state.incoming.lock() {
        let hash = format!("{:x}", Sha256::digest(text.as_bytes()));
        if incoming
            .last
            .as_ref()
            .is_some_and(|(h, t)| *h == hash && t.elapsed() < Duration::from_secs(2))
        {
            return;
        }
        incoming.last = Some((hash, Instant::now()));
        incoming.revision += 1;
        incoming.pending = match config::parse_tool_link(text) {
            Ok(Some(c)) => Some(Ok(c)),
            Ok(None) => None,
            Err(e) => Some(Err(e)),
        };
    }
    let _ = app.emit("incoming-changed", ());
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.set_focus();
    }
}
#[tauri::command]
fn has_official_login(state: State<AppState>) -> Result<bool> {
    Ok(official_auth::detected(&lock(&state.store)?.selected))
}

#[tauri::command]
async fn official_login_status(state: State<'_, AppState>) -> Result<Value> {
    let revision = lock(&state.store)?.revision()?;
    let (status, can_login) = official_auth::status(&revision.0, state.test_mode).await;
    lock(&state.store)?.check_revision(&revision)?;
    Ok(json!({ "status": status, "canLogin": can_login }))
}

#[tauri::command]
async fn login_official(state: State<'_, AppState>) -> Result<bool> {
    if state.test_mode {
        return Err("隔离测试环境无法启动官方登录。".into());
    }
    let revision = lock(&state.store)?.revision()?;
    let receiver = {
        let mut active = lock(&state.official_login)?;
        if active.is_some() {
            return Err("Codex 登录正在进行。".into());
        }
        let (sender, receiver) = tokio::sync::watch::channel(false);
        *active = Some(sender);
        receiver
    };
    let result = official_auth::login(&revision.0, receiver).await;
    *lock(&state.official_login)? = None;
    lock(&state.store)?.check_revision(&revision)?;
    result
}

#[tauri::command]
fn cancel_official_login(state: State<'_, AppState>) -> Result<()> {
    if let Some(sender) = lock(&state.official_login)?.as_ref() {
        let _ = sender.send(true);
    }
    Ok(())
}

#[tauri::command]
fn inspect(tool: Option<Tool>, state: State<AppState>) -> Result<Value> {
    if tool == Some(Tool::Claude) {
        let mut value = lock(&state.claude)?.inspect()?;
        value["testMode"] = json!(state.test_mode);
        return Ok(value);
    }
    let store = lock(&state.store)?;
    let mut value = store.inspect()?;
    // The local credential input explicitly loads the saved key; previews stay redacted.
    let saved_key = match (value["hasKey"].as_bool(), value["baseUrl"].as_str()) {
        (Some(true), Some(base_url)) => store.credentials("", base_url)?.api_key,
        _ => String::new(),
    };
    value["hasOfficialCredentials"] = json!(official_auth::detected(&store.selected));
    value["apiKey"] = json!(saved_key);
    value["testMode"] = json!(state.test_mode);
    Ok(value)
}
#[tauri::command]
async fn check(
    tool: Option<Tool>,
    selection: Option<versions::Selection>,
    force: bool,
    state: State<'_, AppState>,
) -> Result<Value> {
    if tool == Some(Tool::Claude) {
        return Ok(claude::check().await);
    }
    state
        .service
        .lock()
        .await
        .refresh(selection, force, false)
        .await
}
#[tauri::command]
async fn update_template(tool: Option<Tool>, state: State<'_, AppState>) -> Result<Value> {
    if tool == Some(Tool::Claude) {
        return Err("Claude Code 使用内置映射。".into());
    }
    state.service.lock().await.refresh(None, true, true).await
}
#[tauri::command]
async fn choose(
    tool: Option<Tool>,
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    state: State<'_, AppState>,
) -> Result<Value> {
    let (send, receive) = tokio::sync::oneshot::channel();
    app.dialog()
        .file()
        .set_parent(&window)
        .add_filter(
            if tool == Some(Tool::Claude) {
                "Claude 配置"
            } else {
                "Codex 配置"
            },
            if tool == Some(Tool::Claude) {
                &["json"]
            } else {
                &["toml"]
            },
        )
        .pick_file(move |path| {
            let _ = send.send(path);
        });
    let path = receive.await.map_err(|_| "文件选择未完成。".to_string())?;
    if let Some(path) = path {
        let path = path
            .into_path()
            .map_err(|_| "请选择本地配置文件。".to_string())?;
        if tool == Some(Tool::Claude) {
            lock(&state.claude)?.choose(path)?;
        } else {
            lock(&state.store)?.choose(path)?;
        }
    }
    inspect(tool, state)
}
#[tauri::command]
#[allow(clippy::too_many_arguments)]
async fn preview(
    tool: Option<Tool>,
    mapping: Option<claude::Mapping>,
    base_url: String,
    model: String,
    keep_official_login: bool,
    model_channel: Option<ModelChannel>,
    speed: Option<config::Speed>,
    state: State<'_, AppState>,
) -> Result<String> {
    if tool == Some(Tool::Claude) {
        return lock(&state.claude)?.preview(&base_url, &model, &mapping.unwrap_or_default());
    }
    let template = state.service.lock().await.current()?;
    lock(&state.store)?.preview_with_speed(
        &base_url,
        &model,
        keep_official_login,
        model_channel,
        &template,
        speed,
    )
}
fn prune_result(store: &Store, mut result: Value) -> Value {
    if let Some(id) = result["backupId"].as_str() {
        if store.prune(id).is_err() {
            result["warning"] = json!("配置已完成，但旧备份清理失败，请到历史备份中检查。");
        }
    }
    result
}
async fn confirm_native_catalog_migration(window: &tauri::WebviewWindow) -> Result<bool> {
    let (send, receive) = tokio::sync::oneshot::channel();
    window.dialog()
        .message(
            "检测到自定义模型目录。当前 Codex 支持从 API 获取模型列表，是否切换到远程目录？\n\n原目录文件会保留。无论选择哪项，都会保存 API 地址、密钥和模型配置。",
        )
        .parent(window)
        .title("使用远程模型目录？")
        .kind(MessageDialogKind::Warning)
        .buttons(MessageDialogButtons::OkCancelCustom(
            "使用远程目录".into(),
            "保留当前目录".into(),
        ))
        .show(move |confirmed| {
            let _ = send.send(confirmed);
        });
    receive.await.map_err(|_| "确认操作未完成。".into())
}
#[tauri::command]
#[allow(clippy::too_many_arguments)]
async fn configure(
    tool: Option<Tool>,
    mapping: Option<claude::Mapping>,
    connection: Connection,
    keep_official_login: bool,
    model_channel: Option<ModelChannel>,
    speed: Option<config::Speed>,
    window: tauri::WebviewWindow,
    state: State<'_, AppState>,
) -> Result<Value> {
    if tool == Some(Tool::Claude) {
        let _incoming = lock(&state.incoming)?;
        return lock(&state.claude)?.configure(connection, &mapping.unwrap_or_default());
    }
    let revision = lock(&state.incoming)?.revision;
    let result = configure_codex(
        &window,
        &state,
        revision,
        connection,
        keep_official_login,
        model_channel,
        speed,
    )
    .await?;
    if result.is_null() {
        return Err("收到新的配置链接，请等待新配置完成。".into());
    }
    Ok(result)
}

async fn configure_codex(
    window: &tauri::WebviewWindow,
    state: &AppState,
    revision: u64,
    connection: Connection,
    keep_official_login: bool,
    model_channel: Option<ModelChannel>,
    speed: Option<config::Speed>,
) -> Result<Value> {
    let (client, targets, template) = {
        let mut service = state.service.lock().await;
        service.refresh(None, true, false).await?;
        (
            service.client().clone(),
            service.targets()?,
            service.current()?,
        )
    };
    let version = versions::client_version(&targets)
        .ok_or_else(|| "未识别到内核版本，请先选择 Codex 版本。".to_string())?;
    let (revision_before, mut resolved, channel, action) = {
        let store = lock(&state.store)?;
        let revision_before = store.revision()?;
        let channel = store.configuration_channel(model_channel)?;
        (
            revision_before,
            store.credentials(&connection.api_key, &connection.base_url)?,
            channel,
            store.catalog_action(channel, templates::native_catalog(&template))?,
        )
    };
    resolved.model = connection.model;
    let confirmed =
        action == CatalogAction::Confirm && confirm_native_catalog_migration(window).await?;
    let catalog = if action == CatalogAction::Local {
        network::optional_catalog(&client, resolved.clone(), &version).await
    } else {
        None
    };
    let service = state.service.lock().await;
    if versions::request(&service.targets()?) != versions::request(&targets)
        || service.current()? != template
    {
        return Err("所选 Codex 版本或模板已变化，请重新配置。".into());
    }
    let incoming = lock(&state.incoming)?;
    if incoming.revision != revision {
        return Ok(Value::Null);
    }
    let mut store = lock(&state.store)?;
    store.check_revision(&revision_before)?;
    let plan = store.prepare_with_speed(
        resolved.clone(),
        keep_official_login,
        &template,
        Some(channel),
        speed,
    )?;
    if let Some(catalog) = catalog {
        store.attach_catalog(&plan, &resolved, &catalog)?;
    } else if action == CatalogAction::Native || confirmed {
        store.attach_native_catalog(&plan, &resolved, confirmed)?;
    }
    let result = store.apply(&plan)?;
    Ok(prune_result(&store, result))
}
#[tauri::command]
fn switch_speed(
    tool: Option<Tool>,
    speed: config::Speed,
    state: State<'_, AppState>,
) -> Result<Value> {
    if tool == Some(Tool::Claude) {
        return Err("Claude Code 不支持此速度切换。".into());
    }
    lock(&state.store)?.switch_speed(speed)
}
#[tauri::command]
fn update_connection(
    tool: Option<Tool>,
    update: config::ConnectionUpdate,
    state: State<AppState>,
) -> Result<Value> {
    if tool == Some(Tool::Claude) {
        lock(&state.claude)?.update_connection(update)?;
    } else {
        let mut store = lock(&state.store)?;
        let result = store.update_connection(update)?;
        prune_result(&store, result);
    }
    inspect(tool, state)
}
#[tauri::command]
fn switch_transport(
    tool: Option<Tool>,
    supports_websockets: bool,
    state: State<'_, AppState>,
) -> Result<Value> {
    if tool == Some(Tool::Claude) {
        return Err("Claude Code 不支持此传输协议切换。".into());
    }
    lock(&state.store)?.switch_transport(supports_websockets)
}
#[tauri::command]
fn switch_login_preference(
    tool: Option<Tool>,
    enabled: bool,
    state: State<'_, AppState>,
) -> Result<Value> {
    if tool == Some(Tool::Claude) {
        return Err("Claude Code 不支持此登录设置。".into());
    }
    lock(&state.store)?.switch_login_preference(enabled)
}
#[tauri::command]
async fn switch_channel(
    tool: Option<Tool>,
    channel: String,
    app: tauri::AppHandle,
    state: State<'_, AppState>,
) -> Result<Value> {
    if tool == Some(Tool::Claude) {
        return Err("Claude Code 不支持此通道切换。".into());
    }
    let (result, pending) = {
        let mut store = lock(&state.store)?;
        let result = store.switch_channel(&channel)?;
        let pending = if channel == "api" {
            Some((store.api_connection()?, store.revision()?))
        } else {
            None
        };
        (result, pending)
    };
    if let Some((connection, revision)) = pending {
        tauri::async_runtime::spawn(async move {
            let _ = sync_catalog(app.state::<AppState>(), connection, revision, false).await;
        });
    }
    Ok(result)
}
#[tauri::command]
async fn incoming(
    tool: Option<Tool>,
    keep_official_login: bool,
    window: tauri::WebviewWindow,
    state: State<'_, AppState>,
) -> Result<Value> {
    let (connection, revision) = {
        let mut pending = lock(&state.incoming)?;
        if pending.pending.as_ref().is_some_and(|v| {
            v.as_ref()
                .is_ok_and(|(target, _)| *target != SetupTarget::from(tool.unwrap_or_default()))
        }) {
            return Ok(Value::Null);
        }
        (pending.pending.take(), pending.revision)
    };
    let Some(connection) = connection else {
        return Ok(Value::Null);
    };
    let (target, connection) = connection?;
    if target == SetupTarget::Claude {
        let current = lock(&state.incoming)?;
        if current.revision != revision {
            return Ok(Value::Null);
        }
        return lock(&state.claude)?.configure(connection, &claude::Mapping::default());
    }
    // A website configuration link explicitly requests activation of its API connection.
    configure_codex(
        &window,
        &state,
        revision,
        connection,
        keep_official_login,
        Some(ModelChannel::Api),
        None,
    )
    .await
}
#[tauri::command]
fn incoming_tool(state: State<AppState>) -> Result<Option<SetupTarget>> {
    Ok(lock(&state.incoming)?
        .pending
        .as_ref()
        .and_then(|v| v.as_ref().ok().map(|(tool, _)| *tool)))
}
#[tauri::command]
async fn incoming_claude_desktop(state: State<'_, AppState>) -> Result<Value> {
    let (connection, revision) = {
        let incoming = lock(&state.incoming)?;
        let Some(Ok((SetupTarget::ClaudeDesktop, connection))) = incoming.pending.as_ref() else {
            return Ok(Value::Null);
        };
        (connection.clone(), incoming.revision)
    };
    let models = claude::models(connection.clone()).await?;
    let mut incoming = lock(&state.incoming)?;
    if incoming.revision != revision {
        return Ok(Value::Null);
    }
    let keys = lock(&state.desktop_keys)?;
    let store = desktop_store(&state, &keys)?;
    let status = store.inspect()?;
    let options = claude_desktop::Options {
        model_discovery: status["modelDiscovery"].as_bool().unwrap_or(true),
        context_1m: status["context1m"].as_bool().unwrap_or(true),
        allow_all_websites: status["allowAllWebsites"].as_bool().unwrap_or(false),
        models: models
            .into_iter()
            .filter(|model| claude_desktop::native_model(model))
            .collect(),
    };
    store.apply(&connection, &options)?;
    incoming.pending = None;
    store.inspect()
}
async fn sync_catalog(
    state: State<'_, AppState>,
    connection: Connection,
    revision: (PathBuf, String),
    create_backup: bool,
) -> Result<Value> {
    let (client, version, native, request) = {
        let service = state.service.lock().await;
        (
            service.client().clone(),
            versions::client_version(&service.targets()?)
                .ok_or_else(|| "未识别到内核版本，请先选择 Codex 版本。".to_string())?,
            templates::native_catalog(&service.current()?),
            versions::request(&service.targets()?),
        )
    };
    {
        let store = lock(&state.store)?;
        store.check_revision(&revision)?;
        if matches!(
            store.catalog_action(ModelChannel::Api, native)?,
            CatalogAction::Preserve | CatalogAction::Confirm
        ) {
            return Ok(json!({"changed":false,"native":false}));
        }
    }
    if native {
        let mut store = lock(&state.store)?;
        store.check_revision(&revision)?;
        let plan = store.prepare_api_switch()?;
        if !store.attach_native_catalog(&plan, &connection, false)? {
            return Ok(json!({"changed":false,"native":true}));
        }
        let mut result = store.apply_with_backup(&plan, create_backup)?;
        result["changed"] = json!(true);
        result["native"] = json!(true);
        return Ok(prune_result(&store, result));
    }
    let catalog = network::catalog(&client, connection.clone(), &version).await?;
    // Changing the selected runtimes does not change config.toml; guard that race separately.
    let service = state.service.lock().await;
    if versions::request(&service.targets()?) != request
        || templates::native_catalog(&service.current()?)
    {
        return Err("所选 Codex 版本已变化，请重新刷新。".into());
    }
    let mut store = lock(&state.store)?;
    store.check_revision(&revision)?;
    if store.catalog_matches(&catalog)? {
        return Ok(json!({"changed":false}));
    }
    let plan = store.prepare_api_switch()?;
    store.attach_catalog(&plan, &connection, &catalog)?;
    let mut result = store.apply_with_backup(&plan, create_backup)?;
    result["changed"] = json!(true);
    Ok(prune_result(&store, result))
}
#[tauri::command]
async fn quota(tool: Option<Tool>, channel: String, state: State<'_, AppState>) -> Result<Value> {
    let source = if tool == Some(Tool::Claude) {
        if channel != "api" {
            return Err("未知额度来源。".into());
        }
        let store = lock(&state.claude)?;
        let info = store.inspect()?;
        let base = info["baseUrl"].as_str().ok_or("请先完成 API 配置。")?;
        quota::Source::Api(store.credentials("", base)?)
    } else {
        quota::source(&*lock(&state.store)?, &channel)?
    };
    quota::query(source).await
}
#[tauri::command]
async fn measure_api_address(origin: String) -> Result<network::gateway::Measurement> {
    network::gateway::measure(&origin).await
}

#[tauri::command]
async fn models(
    tool: Option<Tool>,
    api_key: String,
    base_url: String,
    state: State<'_, AppState>,
) -> Result<Vec<String>> {
    if tool == Some(Tool::Claude) {
        let connection = lock(&state.claude)?.credentials(&api_key, &base_url)?;
        return claude::models(connection).await;
    }
    let (client, version) = {
        let service = state.service.lock().await;
        (
            service.client().clone(),
            versions::client_version(&service.targets()?)
                .ok_or_else(|| "未识别到内核版本，请先选择 Codex 版本。".to_string())?,
        )
    };
    let connection = lock(&state.store)?.credentials(&api_key, &base_url)?;
    network::models(&client, connection, &version).await
}
#[tauri::command]
fn backups(tool: Option<Tool>, state: State<AppState>) -> Result<Vec<Value>> {
    if tool == Some(Tool::Claude) {
        return lock(&state.claude)?.list();
    }
    lock(&state.store)?.list()
}
#[tauri::command]
fn backup_preview(id: String, tool: Option<Tool>, state: State<AppState>) -> Result<Value> {
    if tool == Some(Tool::Claude) {
        return lock(&state.claude)?.backup_preview(&id);
    }
    lock(&state.store)?.backup_preview(&id)
}
#[tauri::command]
async fn restore(
    tool: Option<Tool>,
    id: String,
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    state: State<'_, AppState>,
) -> Result<Value> {
    let (file, hash) = if tool == Some(Tool::Claude) {
        lock(&state.claude)?.restore_state(&id)?
    } else {
        lock(&state.store)?.restore_state(&id)?
    };
    let (send, receive) = tokio::sync::oneshot::channel();
    app.dialog()
        .message(format!("还原 {}？当前配置会先备份。", file.display()))
        .parent(&window)
        .title("还原配置")
        .kind(MessageDialogKind::Warning)
        .buttons(MessageDialogButtons::OkCancelCustom(
            "还原".into(),
            "取消".into(),
        ))
        .show(move |confirmed| {
            let _ = send.send(confirmed);
        });
    if !receive.await.map_err(|_| "确认操作未完成。".to_string())? {
        return Ok(json!({"canceled": true}));
    }
    if tool == Some(Tool::Claude) {
        return lock(&state.claude)?.restore(&id, &hash);
    }
    let mut store = lock(&state.store)?;
    let result = store.restore(&id, &hash)?;
    Ok(prune_result(&store, result))
}
#[tauri::command]
async fn delete_backup(
    tool: Option<Tool>,
    id: String,
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    state: State<'_, AppState>,
) -> Result<Value> {
    if tool == Some(Tool::Claude) {
        lock(&state.claude)?.validate_backup(&id)?;
    } else {
        lock(&state.store)?.validate_backup(&id)?;
    }
    let (send, receive) = tokio::sync::oneshot::channel();
    app.dialog()
        .message("将此备份移至废纸篓或回收站？")
        .parent(&window)
        .title("删除备份")
        .kind(MessageDialogKind::Warning)
        .buttons(MessageDialogButtons::OkCancelCustom(
            "移至废纸篓".into(),
            "取消".into(),
        ))
        .show(move |confirmed| {
            let _ = send.send(confirmed);
        });
    if !receive.await.map_err(|_| "确认操作未完成。".to_string())? {
        return Ok(json!({"canceled": true}));
    }
    if tool == Some(Tool::Claude) {
        lock(&state.claude)?.delete(&id)?;
    } else {
        lock(&state.store)?.delete(&id)?;
    }
    Ok(json!({"id": id}))
}
fn data_paths() -> Result<(PathBuf, PathBuf, bool)> {
    #[cfg(debug_assertions)]
    if let Some(root) = std::env::var_os("CODEXBEI_TEST_ROOT") {
        let root = PathBuf::from(root);
        if !root.is_absolute() {
            return Err("测试目录必须使用绝对路径。".into());
        }
        config::private_dir(&root)?;
        return Ok((root.join("data"), root.join("config.toml"), true));
    }
    let data = dirs::data_local_dir()
        .ok_or_else(|| "无法定位应用数据目录。".to_string())?
        .join("CodexBei");
    let home = dirs::home_dir().ok_or_else(|| "无法定位用户目录。".to_string())?;
    let folder = std::env::var_os("CODEX_HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|| home.join(".codex"));
    if !folder.is_absolute() {
        return Err("CODEX_HOME 必须使用绝对路径。".into());
    }
    Ok((data, folder.join("config.toml"), false))
}
#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default();
    #[cfg(target_os = "macos")]
    let builder = builder.menu(macos_menu::build);

    builder
        .plugin(tauri_plugin_single_instance::init(|app, _, _| {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.show();
                let _ = window.set_focus();
            }
        }))
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_deep_link::init())
        .setup(|app| {
            let (root, file, test_mode) = data_paths().map_err(std::io::Error::other)?;
            if app.config().identifier.ends_with(".test") && !test_mode {
                return Err(std::io::Error::other(
                    "测试应用必须设置 CODEXBEI_TEST_ROOT 隔离目录。",
                )
                .into());
            }
            let service =
                matching::Service::new(root.join("cache")).map_err(std::io::Error::other)?;
            let claude_file = if test_mode {
                root.join("claude/settings.json")
            } else {
                std::env::var_os("CLAUDE_CONFIG_DIR")
                    .map(PathBuf::from)
                    .unwrap_or_else(|| dirs::home_dir().unwrap().join(".claude"))
                    .join("settings.json")
            };
            let claude = claude::Store::new(root.join("claude-backups"), claude_file)
                .map_err(std::io::Error::other)?;
            let desktop_root = root.join("claude-desktop");
            let store = Store::new(root, file).map_err(std::io::Error::other)?;
            app.manage(AppState {
                pending_repair: Mutex::default(),
                store: Mutex::new(store),
                official_login: Mutex::new(None),
                claude: Mutex::new(claude),
                desktop_root,
                desktop_keys: Mutex::new(claude_desktop::KeyStore::new(test_mode)),
                incoming: Mutex::new(Incoming {
                    pending: None,
                    last: None,
                    revision: 0,
                }),
                service: tokio::sync::Mutex::new(service),
                test_mode,
            });
            let handle = app.handle().clone();
            app.deep_link().on_open_url(move |event| {
                for url in event.urls() {
                    receive(&handle, url.as_str());
                }
            });
            if let Some(urls) = app.deep_link().get_current()? {
                for url in urls {
                    receive(app.handle(), url.as_str());
                }
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            inspect,
            has_official_login,
            official_login_status,
            login_official,
            cancel_official_login,
            check,
            check_mirror_update,
            check_github_update,
            mirror_release_update,
            measure_api_address,
            update_template,
            choose,
            open_config_file,
            preview,
            configure,
            update_connection,
            switch_channel,
            switch_transport,
            switch_login_preference,
            switch_speed,
            incoming,
            incoming_tool,
            incoming_claude_desktop,
            models,
            quota,
            backups,
            backup_preview,
            restore,
            delete_backup,
            open_chatgpt_installer,
            restart_chatgpt,
            open_claude_installer,
            open_claude_desktop_installer,
            open_claude_desktop_offline_installer,
            repair_claude_desktop_runtime,
            claude_desktop_installation,
            claude_desktop_status,
            claude_desktop_models,
            configure_claude_desktop,
            open_wallet,
            windows_diagnostics,
            repair_windows_diagnostic
        ])
        .run(tauri::generate_context!())
        .expect("CodexBei failed to start");
}

#[cfg(test)]
mod download_tests {
    use super::*;

    #[test]
    fn mirrors_the_announced_release_path_from_both_update_feeds() {
        let filename = "CodexBei_0.2.4_aarch64-apple-darwin.app.tar.gz";
        let expected = format!("{RELEASE_MIRROR}/downloads/0.2.4/{filename}");
        for prefix in [
            "https://codexbei.beiapi.top/downloads/0.2.4",
            "https://github.com/Yorick-Ryu/CodexBei/releases/download/v0.2.4",
        ] {
            let original = format!("{prefix}/{filename}").parse().unwrap();
            assert_eq!(
                mirrored_update_url(&original, "0.2.4").unwrap().as_str(),
                expected
            );
            assert!(mirrored_update_url(&original, "0.2.5").is_none());
        }
    }
}
