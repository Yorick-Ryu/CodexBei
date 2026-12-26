// Browser-only visual fixture. This module is unreachable in production builds.
import { mockIPC, mockWindows } from "@tauri-apps/api/mocks";
import { defaultClaudeAddress, defaultCodexAddress } from "./ApiAddressPicker";
mockWindows("main");
const previewParams = new URLSearchParams(location.search);
const missingClaudeRuntimeParam = previewParams.get("screen") === "claude-runtime-missing";
let missingClaudeRuntime = missingClaudeRuntimeParam;
const savedClaudeDesktop = previewParams.get("screen") === "claude-saved" || missingClaudeRuntimeParam;
let openClaudeDesktop = savedClaudeDesktop;
const installerDownloadFailed = previewParams.get("screen") === "codex-download-failed";
const missingInstallation = previewParams.get("screen") === "missing" || installerDownloadFailed;
const previewPlatform = previewParams.get("platform") === "darwin" ? "darwin" : "windows";
const firstConnection = previewParams.get("screen") === "first" || missingInstallation;
let supportsWebsockets = firstConnection;
let proxyRepaired = false;
let cliRestored = false;
const cliPath = "D:\\tools\\codex-history-compat.exe";
let connection = { apiKey: firstConnection ? "" : "demo-preview-key", hasKey: !firstConnection, baseUrl: defaultCodexAddress, model: "gpt-6-astra", serviceTier: "default", modelChannel: "api", keepOfficialLogin: false };
const installations = missingInstallation ? [] : [{ id: "preview-desktop", kind: "desktop", runtimeVersion: "0.153.4", appVersion: "26.903.8094.0" }];
mockIPC(async (cmd, raw) => {
  const args = raw as Record<string, unknown>;
  if (cmd === "measure_api_address") {
    const samples = { [defaultClaudeAddress]: 42, "https://api-cf.beiapi.top": 58, "https://api.novapi.cn": 77, "https://api.dianapi.cn": 127 };
    return { medianMs: samples[String(args.origin)], successes: 3, failures: [] };
  }
  if (cmd === "incoming_tool") {
    if (!openClaudeDesktop) return null;
    openClaudeDesktop = false;
    return "claude-desktop";
  }
  if (args.tool === "claude") {
    if (cmd === "claude_desktop_installation") return {
      installed: previewParams.get("screen") !== "claude-missing",
      platform: previewPlatform === "darwin" ? "macos" : "windows",
      runtimeMissing: missingClaudeRuntime,
    };
    if (cmd === "claude_desktop_status") return savedClaudeDesktop
      ? { configured: true, hasKey: true, canRefresh: true, baseUrl: defaultClaudeAddress, modelDiscovery: true, models: [] }
      : { configured: false, models: [] };
    if (cmd === "claude_desktop_models") return ["claude-opus-5-6", "claude-sonnet-5-6"];
    if (cmd === "incoming_claude_desktop" || cmd === "open_claude_desktop_offline_installer") return null;
    if (cmd === "repair_claude_desktop_runtime") {
      missingClaudeRuntime = false;
      return { repaired: true, version: "2.1.326", targets: ["C:\\Users\\Example\\AppData\\Local\\Claude-3p\\claude-code\\2.1.326"] };
    }
    if (cmd === "inspect") return { file: "C:\\Users\\Example\\.claude\\settings.json", testMode: true,
      baseUrl: defaultClaudeAddress, model: "claude-sonnet-test", hasKey: true, apiKey: "sk-preview-placeholder",
      modelChannel: "api", keepOfficialLogin: false, platform: "windows" };
    if (cmd === "check") return { installations: [], selection: { mode: "auto" }, template: {id: "claude-builtin", version: "1.0.0", digest: "claude-v1"}, latestTemplate: null, templateUpdateAvailable: false, offline: false, needsSelection: false, modelClientVersion: "claude" };
    if (cmd === "models") return ["claude-sonnet-test", "claude-opus-test"];
    if (cmd === "preview") return JSON.stringify({env: {ANTHROPIC_BASE_URL: args.baseUrl, ANTHROPIC_MODEL: args.model, ANTHROPIC_AUTH_TOKEN: "（已隐藏）"}}, null, 2);
  }
  if (cmd === "inspect") return {
    file: "C:\\Users\\Example\\.codex\\config.toml", testMode: true,
    ...connection, supportsWebsockets, platform: previewPlatform,
  };
  if (cmd === "configure") {
    const next = args.connection as {apiKey:string;baseUrl:string;model:string};
    if (!next.apiKey.trim()) throw "请输入 API 密钥。";
    connection = {...connection, ...next, hasKey:true, keepOfficialLogin:args.keepOfficialLogin === true};
    return {};
  }
  if (cmd === "switch_login_preference") { connection.keepOfficialLogin = args.enabled === true; return {}; }
  if (cmd === "switch_speed") { connection.serviceTier = args.speed === "fast" ? "fast" : "default"; return {}; }
  if (cmd === "switch_channel") { connection.modelChannel = args.channel === "official" ? "official" : "api"; return {}; }
  if (cmd === "quota") return {channel:"api",rows:[{label:"余额",value:"$128.50"},{label:"密钥余额",value:"不限"}],groups:[]};
  if (cmd === "has_official_login") return false;
  if (cmd === "official_login_status") return { status: "missing", canLogin: false };
  if (cmd === "open_chatgpt_installer" && installerDownloadFailed) {
    throw "无法打开安装入口，请用浏览器访问 https://get.microsoft.com/installer/download/9PLM9XGG6VKS?cid=website_cta_psi";
  }
  if (cmd === "restart_chatgpt") return null;
  if (cmd === "switch_transport") { supportsWebsockets = args.supportsWebsockets === true; return { changed: true }; }
  if (cmd === "check") return {
    installations, selection: { mode: "auto" }, template: { id: "preview", version: "1.0.0", digest: "preview" },
    latestTemplate: null, templateUpdateAvailable: false, offline: false, needsSelection: false, modelClientVersion: "0.153.4",
  };
  if (cmd === "models") return ["gpt-6-astra"];
  if (cmd === "preview") return `model_provider = "custom"\nmodel = "${String(args.model)}"\n\n[model_providers.custom]\nbase_url = "${String(args.baseUrl || defaultCodexAddress)}"\nwire_api = "responses"\nsupports_websockets = ${supportsWebsockets}\nexperimental_bearer_token = "（已隐藏）"`;
  if (cmd === "repair_windows_diagnostic") {
    if (args.kind === "cliPath") {
      cliRestored = true;
      return { commented: 0, removed: ["CODEX_CLI_PATH"], failed: 0 };
    }
    proxyRepaired = true;
    return { commented: 1, removed: ["HTTP_PROXY", "HTTPS_PROXY"], failed: 0 };
  }
  if (cmd === "windows_diagnostics") {
    await new Promise(resolve => setTimeout(resolve, 650));
    return {
      schemaVersion: 1, hasDotEnvProxy: !proxyRepaired,
      repairId: proxyRepaired && cliRestored ? null : "preview",
      repairTargets: [
        ...(cliRestored ? [] : [{ source: "user", name: "CODEX_CLI_PATH", value: cliPath, line: 0 }]),
        ...(proxyRepaired ? [] : [
          { source: "dotEnv", name: "HTTPS_PROXY", line: 3, value: "http://127.0.0.1:7890" },
          ...["HTTP_PROXY", "HTTPS_PROXY"].map(name => ({ source: "user", name, line: 0, value: "http://127.0.0.1:12450" })),
        ]),
      ],
      configurations: [{ source: "当前配置（示例）", content: 'model = "gpt-5.6-sol"\nmodel_provider = "custom"\n\n[model_providers.custom]\nbase_url = "https://api.beiapi.cn/v1"\nexperimental_bearer_token = "（已隐藏）"\nsupports_websockets = false\nhttp_headers = { Authorization = "（已隐藏）", "x-client" = "codex" }' }], checks: [
        { name: "示例报告", status: "info", detail: "这是 Windows 界面热预览，未检测当前电脑。" },
        ...["Process", "User", "Machine"].map(scope => {
          const set = !cliRestored && scope !== "Machine";
          return { name: `CODEX_CLI_PATH：${scope}`, status: set ? "warning" : "ok", detail: set ? cliPath : "UNSET" };
        }),
        ...(proxyRepaired ? [{ name: "Codex .env", status: "ok", detail: "proxy_entries=0" }] : [
          { name: "Codex .env", status: "warning", detail: "HTTPS_PROXY=http://127.0.0.1:7890; port=7890; tcp=UNREACHABLE" },
          ...["HTTP_PROXY", "HTTPS_PROXY"].map(name => ({ name: "环境变量：User", status: "warning", detail: `${name}=http://127.0.0.1:12450; port=12450; tcp=UNREACHABLE` })),
        ]),
        { name: "Windows 手动代理", status: "info", detail: "ProxyEnable=0" },
        { name: "直连 HTTPS", status: "ok", detail: "GET https://api.beiapi.cn/v1/models; auth=NONE; HTTP 401; curl_exit=0; total=0.58s" },
        { name: "内核版本", status: "ok", detail: "version=0.153.4; exit=0" },
      ],
    };
  }
  if (cmd === "plugin:app|version") return "0.1.1-alpha.1";
  if (cmd === "check_mirror_update") throw "预览使用本地更新数据。";
  if (cmd === "mirror_release_update") return null;
  if (cmd === "plugin:updater|check") return new URLSearchParams(location.search).get("update") === "available"
    ? { rid: 42, currentVersion: "0.1.1-alpha.1", version: "0.2.0-preview", body: "红点展示用模拟更新，不会下载或安装。", rawJson: {} }
    : null;
  if (cmd === "plugin:updater|download") {
    const channel = args.onEvent as { onmessage: (message: unknown) => void };
    const emit = (message: unknown) => channel.onmessage(message);
    emit({ event: "Started", data: { contentLength: 100 } });
    for (let i = 0; i < 10; i++) {
      await new Promise(resolve => setTimeout(resolve, 700));
      emit({ event: "Progress", data: { chunkLength: 10 } });
    }
    emit({ event: "Finished" });
    return 43;
  }
  if (cmd === "plugin:updater|install") { await new Promise(resolve => setTimeout(resolve, 2000)); return null; }
  if (cmd === "plugin:process|restart") { await new Promise(resolve => setTimeout(resolve, 1500)); location.replace("/?preview=windows"); return null; }
  if (cmd === "plugin:resources|close" || cmd === "incoming") return null;
  if (cmd === "backups") return [];
  if (cmd === "open_config_file") throw "当前为界面预览；Windows 应用会使用记事本打开所选配置文件。";
  if (cmd.startsWith("plugin:window|")) return null;
  void args;
  throw "界面预览不执行文件操作。";
}, { shouldMockEvents: true });
document.body.dataset.uiPreview = "true";
document.title = "CodexBei · UI 预览（示例数据）";
