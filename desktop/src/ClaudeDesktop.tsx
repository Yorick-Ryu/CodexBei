import { useCallback, useEffect, useRef, useState, type MutableRefObject } from "react";
import { listen } from "@tauri-apps/api/event";
import { incomingTool, toolApi, type ClaudeDesktopStatus, type Connection } from "./api";
import { ToolTabs, type AppTool } from "./ToolTabs";
import { ModelPicker } from "./ModelPicker";
import { ApiAddressPicker, defaultClaudeAddress } from "./ApiAddressPicker";
import { AppSettings } from "./AppSettings";
import { ThemeSelector } from "./ThemeSelector";
import { StatusNotice } from "./StatusNotice";
import { useSoftwareUpdate } from "./SoftwareUpdate";
import { SettingsIcon, EyeIcon, EyeOffIcon, CloseIcon } from "./icons";
import claude from "../assets/agents/claude.svg";
import brand from "../assets/brand/codexbei.svg";

const api = toolApi("claude");
const modelFamilies = ["mythos", "fable", "opus", "sonnet", "haiku"];
const nativeModels = (models: string[]) => {
  // Match the order in claude_desktop::fixed_models, keeping the original API identifiers.
  return [...new Set(models)].flatMap(name => {
    const match = name.replace(/\[1m\]$/i, "").match(/^(?:anthropic\/)?claude-([^-]+)-(\d.*)$/);
    if (!match) return [];
    const rank = modelFamilies.indexOf(match[1]);
    if (rank < 0) return [];
    const version = match[2].split("-").filter(part => /^\d+$/.test(part)).map(Number);
    return [{ name, rank, version }];
  }).sort((a, b) => {
    if (a.rank !== b.rank) return a.rank - b.rank;
    for (let i = 0; i < Math.min(a.version.length, b.version.length); i++) {
      if (a.version[i] !== b.version[i]) return b.version[i] - a.version[i];
    }
    return b.version.length - a.version.length || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  }).map(model => model.name);
};
const preferredModel = (models: string[]) => models.find(name => /claude-sonnet-/.test(name)) || models[0] || "";
function savedAccess(status: ClaudeDesktopStatus) {
  if (!status.hasKey || !status.baseUrl) return null;
  return { baseUrl: status.baseUrl, canRefresh: !!status.canRefresh, error: status.keyStoreError };
}
function gatewayUrl(address: string) {
  try { return new URL(address.trim()).href.replace(/\/+$/, "").replace(/\/v1$/, ""); }
  catch { return ""; }
}
export type DesktopDraft = { connection: Connection; models: string[]; modelDiscovery: boolean; context1m: boolean; allowAllWebsites: boolean; expanded: boolean; access: ReturnType<typeof savedAccess>; addressEdited: boolean };
export type DesktopInstallation = Awaited<ReturnType<typeof api.claudeDesktopInstallation>>;

export function ClaudeDesktop({ onChangeTool, draftRef, installationRef }: {
  onChangeTool: (tool: AppTool) => void; draftRef: MutableRefObject<DesktopDraft | null>;
  installationRef: MutableRefObject<DesktopInstallation | null>;
}) {
  const initial = useRef(draftRef.current);
  const [connection, setConnection] = useState<Connection>(initial.current?.connection || { baseUrl: defaultClaudeAddress, apiKey: "", model: "" });
  const [access, setAccess] = useState(initial.current?.access ?? null);
  const sameGateway = !!access && gatewayUrl(connection.baseUrl) === gatewayUrl(access.baseUrl);
  const hasInput = !!connection.apiKey.trim();
  const canRefresh = hasInput || (sameGateway && !!access?.canRefresh);
  const retryUnlock = !hasInput && sameGateway && !!access?.error;
  const [addressEdited, setAddressEdited] = useState(initial.current?.addressEdited ?? false);
  const [models, setModels] = useState(initial.current?.models || []);
  const [modelDiscovery, setModelDiscovery] = useState(initial.current?.modelDiscovery ?? true);
  const previewModel = models.includes(connection.model) ? connection.model : preferredModel(models);
  const [context1m, setContext1m] = useState(initial.current?.context1m ?? true);
  const [allowAllWebsites, setAllowAllWebsites] = useState(initial.current?.allowAllWebsites ?? false);
  const [busy, setBusy] = useState(false);
  const [initializing, setInitializing] = useState(!initial.current);
  const [installation, setInstallation] = useState(installationRef.current);
  const [repairing, setRepairing] = useState(false);
  const attemptedBuild = useRef<string | null>(null);
  const [repairNoticeDismissed, setRepairNoticeDismissed] = useState(false);
  const [installationError, setInstallationError] = useState("");
  const [installationRefresh, setInstallationRefresh] = useState(0);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  useEffect(() => {
    if (!message) return;
    const timer = setTimeout(() => setMessage(""), 3000);
    return () => clearTimeout(timer);
  }, [message]);
  const [expanded, setExpanded] = useState(initial.current?.expanded ?? false);
  const [visibleKey, setVisibleKey] = useState(false);
  const [modelsLoading, setModelsLoading] = useState(false);
  const [modelStatus, setModelStatus] = useState("");
  const [modelRefresh, setModelRefresh] = useState(0);
  const busyRef = useRef(false);
  const incomingQueued = useRef(false);
  const drainIncoming = useRef<() => void>(() => {});
  useEffect(() => {
    let active = true;
    let checking = false;
    let poll = true;
    const check = async () => {
      if (checking || busyRef.current) return;
      checking = true;
      try {
        const value = await api.claudeDesktopInstallation();
        if (!active) return;
        installationRef.current = value.installed ? value : null;
        setInstallation(value); setInstallationError("");
        poll = !value.installed || value.runtimeMissing || !!value.runtimePending;
      } catch (error) {
        if (active && !installationRef.current) setInstallationError(typeof error === "string" ? error : "无法检测安装状态，请重试。");
      } finally { checking = false; }
    };
    const onFocus = () => void check();
    const timer = window.setInterval(() => { if (poll) void check(); }, 10_000);
    window.addEventListener("focus", onFocus);
    void check();
    return () => { active = false; window.clearInterval(timer); window.removeEventListener("focus", onFocus); };
  }, [installationRefresh, installationRef]);
  useEffect(() => {
    if (!initializing) draftRef.current = { connection, models, modelDiscovery, context1m, allowAllWebsites, expanded, access, addressEdited };
  }, [initializing, connection, models, modelDiscovery, context1m, allowAllWebsites, expanded, access, addressEdited, draftRef]);
  useEffect(() => {
    if (initial.current) return;
    let active = true;
    api.claudeDesktopStatus().then(value => {
      if (!active) return;
      setAccess(savedAccess(value));
      setModels(nativeModels(value.models || []));
      setConnection(current => ({ ...current, apiKey: "", baseUrl: value.baseUrl || current.baseUrl, model: value.model || current.model }));
      setModelDiscovery(value.modelDiscovery ?? true); setContext1m(value.context1m ?? true);
      setAllowAllWebsites(value.allowAllWebsites ?? false);
    }).catch(error => { if (active) setError(typeof error === "string" ? error : "无法读取桌面版状态。"); })
      .finally(() => { if (active) setInitializing(false); });
    return () => { active = false; };
  }, []);
  const run = useCallback(async (action: () => Promise<void>) => {
    if (busyRef.current) return;
    busyRef.current = true; setBusy(true); setError(""); setMessage("");
    try { await action(); }
    catch (error) { setError(typeof error === "string" ? error : "操作未完成，请重试。"); }
    finally {
      busyRef.current = false; setBusy(false);
      if (incomingQueued.current) drainIncoming.current();
    }
  }, []);
  drainIncoming.current = () => {
    if (busyRef.current || initializing || !installation?.installed) {
      incomingQueued.current = true;
      return;
    }
    incomingQueued.current = false;
    void run(async () => {
      const value = await api.incomingClaudeDesktop();
      if (!value) return;
      setAccess(savedAccess(value));
      setAddressEdited(false); setVisibleKey(false); setModelStatus("");
      setModels(nativeModels(value.models || []));
      setConnection(current => ({ ...current, apiKey: "", baseUrl: value.baseUrl || current.baseUrl, model: value.model || "" }));
      setModelDiscovery(value.modelDiscovery ?? true);
      setContext1m(value.context1m ?? true);
      setAllowAllWebsites(value.allowAllWebsites ?? false);
      setMessage("桌面配置已保存，重新打开 Claude 后生效。");
    });
  };
  useEffect(() => {
    let active = true;
    const checkIncoming = () => {
      void incomingTool().then(tool => {
        if (active && tool === "claude-desktop") drainIncoming.current();
      }).catch(() => {});
    };
    const subscription = listen("incoming-changed", checkIncoming);
    checkIncoming();
    return () => { active = false; void subscription.then(unlisten => unlisten()); };
  }, [initializing, installation?.installed]);
  const update = useSoftwareUpdate({ busy: busy || initializing || repairing, run });
  const isWindows = installation?.platform === "windows";
  const disabled = busy || initializing || repairing;
  const canConfigure = !disabled && installation?.installed === true;
  const localBuild = installation?.platform === "macos" ? installation.localRuntimeBuild : null;
  const showRepairNotice = installation?.installed && (isWindows || installation.platform === "macos")
    && installation.runtimeMissing && !repairNoticeDismissed && !error && !message;
  const repairRuntime = useCallback(async () => {
    if (repairing || busyRef.current) return;
    setRepairing(true);
    setError("");
    setMessage("");
    try {
      const result = await api.repairClaudeDesktopRuntime();
      const refreshed = await api.claudeDesktopInstallation();
      installationRef.current = refreshed.installed ? refreshed : null;
      setInstallation(refreshed);
      if (!result.repaired || !refreshed.installed || refreshed.runtimeMissing || refreshed.runtimePending) {
        throw "Claude Code 组件尚未就绪，请重新检测。";
      }
      setRepairNoticeDismissed(false);
      setMessage(localBuild ? "已从本机补齐 Claude Code 组件。若 Claude 已打开，请退出后重开。" : result?.version
        ? `Claude Code 组件已修复（v${result.version}），请彻底退出并重启 Claude 桌面版。`
        : "Claude Code 组件已修复，请彻底退出并重启 Claude 桌面版。");
    } catch (err) {
      setError(typeof err === "string" ? err : "Claude Code 组件修复未完成，请重试。");
    } finally {
      setRepairing(false);
    }
  }, [repairing, installationRef, localBuild]);
  useEffect(() => {
    if (!localBuild) { attemptedBuild.current = null; return; }
    if (busy || initializing || repairing || error || message || busyRef.current || attemptedBuild.current === localBuild) return;
    attemptedBuild.current = localBuild;
    void repairRuntime();
  }, [localBuild, busy, initializing, repairing, error, message, repairRuntime]);
  useEffect(() => {
    if (!expanded || initializing || !installation?.installed || addressEdited || !canRefresh) {
      setModelsLoading(false);
      return;
    }
    let active = true;
    setModelsLoading(true); setModelStatus("");
    const timer = setTimeout(() => {
      api.claudeDesktopModels(connection.apiKey, connection.baseUrl).then(result => {
        if (!active) return;
        const available = nativeModels(result);
        setModels(available);
        setConnection(current => ({ ...current, model: current.model || preferredModel(available) }));
        setModelStatus(available.length ? "" : "未发现原生 Claude 模型。");
      }).catch(error => {
        if (active) setModelStatus(typeof error === "string" ? error : "模型获取失败，请稍后刷新。");
      }).finally(() => { if (active) setModelsLoading(false); });
    }, 350);
    return () => { active = false; clearTimeout(timer); };
  }, [expanded, initializing, installation?.installed, connection.apiKey, connection.baseUrl, addressEdited, canRefresh, modelRefresh]);
  return <>
    <header className="app-header"><div className="brand-row" data-tauri-drag-region>
      <div className="brand"><img className="logo" src={brand} alt="" />CodexBei</div>
      <div className="toolbar-actions">
        <ToolTabs activeTool="claude-desktop" onChange={onChangeTool} disabled={busy} />
        <AppSettings baseUrl={connection.baseUrl} theme={<ThemeSelector />} isWindows={false}
          updateAvailable={update.available} updatePrompt={update.prompt} updateRow={update.row} historyBusy={busy || repairing}
          extraRows={(isWindows || localBuild) && installation?.installed ? (close) => (
            <button type="button" className="settings-diagnostic-row" disabled={repairing || busy}
              onClick={() => { close(); void repairRuntime(); }}>
              <span>修复 Claude Code 组件</span>
              <span className="settings-row-tail">
                <small>{repairing ? "正在修复…" : localBuild ? "本机组件" : installation.runtimeMissing ? "缺失" : "国内镜像"}</small>
              </span>
            </button>
          ) : undefined} />
      </div>
    </div></header>
    <div className="content-scroll"><main className="config-main desktop-main">
      <section id="claude-desktop-panel" role="tabpanel" aria-labelledby="claude-desktop-tab">
        {installation?.installed === false || installationError ? <div className="config-card install-card">
          <div className="install-card-icon"><img src={claude} alt="" /></div>
          <h2 className="config-title">{installationError ? "无法检测 Claude 桌面版" : "未检测到 Claude 桌面版"}</h2>
          <p className="install-card-message">{installationError || "请先下载安装 Claude 桌面版，完成后开放配置功能。"}</p>
          <div className="install-card-actions">
            <button type="button" className="primary install-card-action" disabled={busy}
              onClick={() => void run(() => api.openClaudeDesktopInstaller())}>下载桌面版</button>
            <button type="button" className="secondary install-card-action" disabled={busy}
              onClick={() => setInstallationRefresh(value => value + 1)}>重新检测</button>
          </div>
        </div> :
        <form onSubmit={event => {
          event.preventDefault();
          if (!canConfigure) return;
          void run(async () => {
            let available = models;
            if (!available.length && canRefresh && (modelDiscovery ? hasInput : !connection.model)) {
              available = nativeModels(await api.claudeDesktopModels(connection.apiKey, connection.baseUrl));
              setModels(available);
            }
            const model = modelDiscovery && !available.includes(connection.model) ? "" : connection.model;
            const selected = { ...connection, model: model || preferredModel(available) };
            if (!selected.model && (!modelDiscovery || hasInput)) {
              setExpanded(true);
              throw "未发现原生 Claude 模型。";
            }
            const value = await api.configureClaudeDesktop(selected, { modelDiscovery, context1m, allowAllWebsites, models: available });
            setAccess(savedAccess(value));
            setAddressEdited(false); setVisibleKey(false); setModelStatus("");
            setConnection({ ...selected, apiKey: "", baseUrl: value.baseUrl || selected.baseUrl });
            setMessage("桌面配置已保存，重新打开 Claude 后生效。");
          });
        }}>
          <div className="config-card">
            <div className="provider-row">
              <div className="provider-info"><h2 className="config-title"><img src={claude} alt="" />配置 Claude 桌面版</h2></div>
              <button type="button" className="text-button settings-toggle" aria-expanded={expanded} aria-controls="desktop-settings"
                onClick={() => setExpanded(value => !value)}><SettingsIcon />{expanded ? "更少设置" : "更多设置"}</button>
            </div>
            <div className="credential-field">
              <div className="label-row"><label htmlFor="desktop-key">API 密钥</label></div>
              <div className="key-control">
                <input id="desktop-key" type={visibleKey ? "text" : "password"} required={!sameGateway} aria-describedby="desktop-key-help"
                  placeholder={sameGateway ? "••••••••••••••••" : ""} autoComplete="off" spellCheck={false}
                  value={connection.apiKey} disabled={disabled}
                  onChange={event => { setModels([]); setModelStatus(""); setConnection(current => ({ ...current, apiKey: event.target.value })); }} />
                <div className="key-actions">
                  <button type="button" className="key-action" disabled={disabled || !connection.apiKey} aria-label={visibleKey ? "隐藏密钥" : "显示密钥"}
                    aria-pressed={visibleKey} onClick={() => setVisibleKey(value => !value)}>{visibleKey ? <EyeOffIcon /> : <EyeIcon />}</button>
                  <button type="button" className="key-action" disabled={disabled || !connection.apiKey} aria-label="清空输入的密钥"
                    onClick={() => { setConnection(current => ({ ...current, apiKey: "" })); setModels([]); setModelStatus(""); setVisibleKey(false); }}><CloseIcon /></button>
                </div>
              </div>
              <p id="desktop-key-help" className="field-feedback" aria-live="polite">{retryUnlock ? access?.error : ""}</p>
            </div>
            <div id="desktop-settings" className="settings-collapse" data-expanded={expanded} aria-hidden={!expanded}
              ref={element => { if (element) element.inert = !expanded; }}>
              <div className="settings-clip"><div className="settings-body desktop-options-body">
                <label htmlFor="desktop-base-url">API 地址</label>
                <ApiAddressPicker id="desktop-base-url" clearId="clear-desktop-base-url"
                  value={connection.baseUrl} disabled={disabled} required={false}
                  onChange={baseUrl => {
                    setAddressEdited(true);
                    setModelStatus("");
                    setModels([]);
                    setConnection(current => ({ ...current, baseUrl, model: "" }));
                  }} />
                <p className="field-feedback" aria-hidden="true" />
                <div className="label-row model-label"><label htmlFor="model">模型</label>
                  <button type="button" className="text-button" disabled={disabled || modelsLoading || (!canRefresh && !retryUnlock)}
                    onClick={() => {
                      if (retryUnlock) {
                        void run(async () => {
                          const status = await api.claudeDesktopStatus();
                          setAccess(savedAccess(status));
                          setAddressEdited(false);
                          if (status.keyStoreError) throw status.keyStoreError;
                        });
                        return;
                      }
                      setAddressEdited(false); setModelRefresh(value => value + 1);
                    }}>{modelsLoading ? "获取中…" : "刷新"}</button>
                </div>
                <ModelPicker required={false} preserveOptionOrder readOnly={modelDiscovery} value={modelDiscovery ? previewModel : connection.model}
                  options={modelDiscovery ? models : nativeModels([...models, connection.model])} disabled={disabled}
                  onChange={model => setConnection(current => ({ ...current, model }))} />
                <p id="models-help" className="field-feedback" role="status" title={modelStatus || undefined}>{modelStatus}</p>
                <div className="desktop-options">
                  <label className="login-option"><input type="checkbox" checked={modelDiscovery} disabled={disabled} onChange={event => setModelDiscovery(event.target.checked)} />启用模型发现</label>
                  <label className="login-option"><input type="checkbox" checked={context1m} disabled={disabled} onChange={event => setContext1m(event.target.checked)} />启用 1M 上下文</label>
                  <label className="login-option"><input type="checkbox" checked={allowAllWebsites} disabled={disabled} onChange={event => setAllowAllWebsites(event.target.checked)} />允许访问所有网站</label>
                </div>
                {(isWindows || installation?.runtimeMissing) && <div className="desktop-runtime-row">
                  <span className="desktop-runtime-status">
                    Claude Code 组件：{installation?.runtimeMissing ? "检测到缺失" : "已就绪"}
                  </span>
                  <button type="button" className="text-button" disabled={disabled}
                    onClick={() => isWindows || localBuild ? void repairRuntime() : setInstallationRefresh(n => n + 1)}>
                    {repairing ? "正在修复…" : !isWindows && !localBuild ? "重新检测" : installation?.runtimeMissing ? "修复组件" : "重新修复"}
                  </button>
                </div>}
              </div></div>
            </div>
            <div className="action-row"><button id="apply" type="submit" className="primary" disabled={!canConfigure || (!hasInput && !sameGateway)}>{busy ? "处理中…" : "一键配置"}</button></div>
          </div>
        </form>}
      </section>
    </main></div>
    <StatusNotice visible={!!(error || message || showRepairNotice)}
      kind={error ? "error" : message ? "success" : "info"}
      formWidth={!!showRepairNotice}
      onClose={() => {
        if (error || message) { setError(""); setMessage(""); }
        else setRepairNoticeDismissed(true);
      }}
      actions={showRepairNotice && (isWindows || localBuild) &&
        <button type="button" className="secondary" disabled={repairing}
          title={isWindows ? "通过国内镜像自动安装并修复 Claude Code 组件" : "从本机 Claude 缓存校验并复制组件"}
          onClick={() => void repairRuntime()}>{repairing ? "正在修复…" : "一键修复"}</button>
      }>
      {error || message || (showRepairNotice &&
        <span><strong>{!isWindows && repairing ? "正在准备 Claude Code 组件" : "检测到 Claude Code 组件缺失"}</strong><br />
          {isWindows ? "可能无法正常对话，点击一键修复后重启 Claude。" : localBuild
            ? "已找到本机组件，无需重新下载。" : "本机暂无匹配的完整组件，下载完成后会自动检测。"}
        </span>)}
    </StatusNotice>
  </>;
}
