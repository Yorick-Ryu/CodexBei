import {
  useCallback,
  useMemo,
  type MutableRefObject,
  useEffect,
  useRef,
  useState,
} from "react";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import {
  toolApi,
  incomingTool,
  type Tool,
  type Mapping,
  type Speed,
  installationLabel,
  type Backup,
  type BackupPreview,
  type Inspection,
  type Matching,
  type OfficialLoginStatus,
  type Outcome,
} from "./api";
import { useSoftwareUpdate } from "./SoftwareUpdate";
import { VersionPicker } from "./VersionPicker";
import { CheckIcon, ChevronLeftIcon, CloseIcon, EyeIcon, EyeOffIcon, SettingsIcon } from "./icons";
import { Modal } from "./Modal";
import { AppSettings } from "./AppSettings";
import { ClaudeDesktop, type DesktopDraft, type DesktopInstallation } from "./ClaudeDesktop";
import { ToolTabs, toolTabs, type AppTool } from "./ToolTabs";
import { QuotaCard } from "./QuotaCard";
import { ThemeSelector } from "./ThemeSelector";
import { Select } from "./Select";
import { ModelPicker } from "./ModelPicker";
import { ApiAddressPicker, apiOrigins, defaultClaudeAddress, defaultCodexAddress } from "./ApiAddressPicker";
import { StatusNotice } from "./StatusNotice";
import brand from "../assets/brand/codexbei.svg";

const date = (value: string) =>
  new Date(value).toLocaleString("zh-CN", { hour12: false });
const errorText = (error: unknown) =>
  typeof error === "string" ? error : "操作未完成，请重试。";

function InstallerErrorNotice({ message, onClose }: { message: string; onClose: () => void }) {
  const [copyStatus, setCopyStatus] = useState("");
  const url = message.match(/https:\/\/\S+$/)?.[0];
  return <StatusNotice visible kind="error" onClose={onClose}
    actions={url && <button type="button" className="secondary" onClick={async () => {
      try {
        await navigator.clipboard.writeText(url);
        setCopyStatus("已复制");
      } catch {
        setCopyStatus("复制失败，可手动选中链接复制。");
      }
    }}>复制链接</button>}>
    {url ? <>
      {message.slice(0, -url.length).trimEnd()}
      <span className="installer-error-url">{url}</span>
      {copyStatus && <span role="status">{copyStatus}</span>}
    </> : message}
  </StatusNotice>;
}

const configureFirstNotice = "请点击一键配置";
function isBeiApiGateway(baseUrl: string | null) {
  if (!baseUrl) return false;
  try {
    const origin = new URL(baseUrl).origin;
    return apiOrigins.includes(origin) || origin === "https://api.beiapi.cn";
  } catch {
    return false;
  }
}

// Match known credential failures, rather than routing any mention of a key here.
const isKeyError = (message: string) => [
  "请输入 API 密钥。",
  "请提供有效的 API 密钥",
  "API 地址已更改或没有可复用密钥，请填写对应密钥。",
  "请输入此地址对应的密钥。",
  "无法获取模型，请检查密钥及访问权限。",
].includes(message);

// Strip Windows verbatim prefixes for display only; keep the original path for I/O.
const displayPath = (path = "") => {
  if (path.startsWith("\\\\?\\UNC\\")) return "\\\\" + path.slice(8);
  if (/^\\\\\?\\[A-Za-z]:\\/.test(path)) return path.slice(4);
  return path;
};

const configuredSpeed = (tier?: string | null): Speed | undefined => {
  if (!tier || tier === "auto") return "standard";
  if (tier === "fast" || tier === "priority") return "fast";
  if (tier === "default") return "standard";
  return undefined;
};
type Draft = { apiKey: string; baseUrl: string; model: string; speed?: Speed; mapping: Mapping; keep: boolean; selectedChannel?: "api" | "official"; expanded: boolean; inspection: Inspection; matching: Matching | null; preview: string; previewError: string };

export function App() {
  const drafts = useRef<Partial<Record<Tool, Draft>>>({});
  const [tool, setTool] = useState<AppTool>("codex");
  const desktopDraft = useRef<DesktopDraft | null>(null);
  const desktopInstallation = useRef<DesktopInstallation | null>(null);
  useEffect(() => {
    let active = true;
    const route = () => { void incomingTool().then(value => { if (active && value) setTool(value); }).catch(() => {}); };
    const subscription = listen("incoming-changed", route);
    route();
    return () => { active = false; void subscription.then(unlisten => unlisten()); };
  }, []);
  return tool === "claude-desktop"
    ? <ClaudeDesktop onChangeTool={setTool} draftRef={desktopDraft} installationRef={desktopInstallation} />
    : <ToolApp key={tool} activeTool={tool} setActiveTool={setTool} drafts={drafts} />;
}

function ToolApp({ activeTool, setActiveTool, drafts }: { activeTool: Tool; setActiveTool: (tool: AppTool) => void; drafts: MutableRefObject<Partial<Record<Tool, Draft>>> }) {
  const initialDraft = useRef(drafts.current[activeTool]);
  const restoringDraft = useRef(!!initialDraft.current);
  const api = useMemo(() => toolApi(activeTool), [activeTool]);
  const isClaude = activeTool === "claude";
  const defaultBase = isClaude ? defaultClaudeAddress : defaultCodexAddress;
  const defaultModel = isClaude ? "claude-sonnet-4-6" : "gpt-6-astra";
  const [mapping, setMapping] = useState<Mapping>(initialDraft.current?.mapping ?? {});
  const [inspection, setInspection] = useState<Inspection | null>(initialDraft.current?.inspection ?? null);
  const [apiKey, setApiKey] = useState(initialDraft.current?.apiKey ?? "");
  const loadedKey = useRef<{ value: string; baseUrl: string } | null>(null);
  const [baseUrl, setBaseUrl] = useState(initialDraft.current?.baseUrl ?? defaultBase);
  const [model, setModel] = useState(initialDraft.current?.model ?? defaultModel);
  const [speed, setSpeed] = useState<Speed | undefined>(initialDraft.current?.speed ?? configuredSpeed(initialDraft.current?.inspection.serviceTier));
  const [keep, setKeep] = useState(initialDraft.current?.keep ?? false);
  const [selectedChannel, setSelectedChannel] = useState(initialDraft.current?.selectedChannel);
  const [officialLoginConfirmOpen, setOfficialLoginConfirmOpen] = useState(false);
  const [officialLogin, setOfficialLogin] = useState<OfficialLoginStatus | null>(null);
  const [officialLoginRunning, setOfficialLoginRunning] = useState(false);
  const [visibleKey, setVisibleKey] = useState(false);
  const [busy, setBusy] = useState(true);
  const [initializing, setInitializing] = useState(true);
  const [configuring, setConfiguring] = useState(false);
  const [channelSwitching, setChannelSwitching] = useState(false);
  const [transportSwitching, setTransportSwitching] = useState(false);
  const [speedSwitching, setSpeedSwitching] = useState(false);
  const [actionTooltip, setActionTooltip] = useState<"provider" | "transport" | "speed" | null>(null);
  const [previewChannel, setPreviewChannel] = useState<string>();
  const [loginPreviewPending, setLoginPreviewPending] = useState(false);
  const [status, setStatus] = useState("");
  const [fileError, setFileError] = useState("");
  const fileErrorRef = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    if (fileError) fileErrorRef.current?.scrollIntoView({ block: "nearest" });
  }, [fileError]);
  const [statusSuccess, setStatusSuccess] = useState(false);
  const [successNoticeId, setSuccessNoticeId] = useState(0);
  useEffect(() => {
    if (!statusSuccess || !status) return;
    const timeout = setTimeout(() => {
      setStatus("");
      setStatusSuccess(false);
    }, 3000);
    return () => clearTimeout(timeout);
  }, [status, statusSuccess, successNoticeId]);
  const [matching, setMatching] = useState<Matching | null>(initialDraft.current?.matching ?? null);
  const [waitingForChatgptInstall, setWaitingForChatgptInstall] = useState(false);
  const [openingInstaller, setOpeningInstaller] = useState(false);
  const openingInstallerRef = useRef(false);
  const [installerError, setInstallerError] = useState("");
  const [installHintDismissed, setInstallHintDismissed] = useState(() => {
    try { return localStorage.getItem("codexbei.desktop-install-hint-dismissed") === "true"; }
    catch { return false; }
  });
  const [claudeInstallHintDismissed, setClaudeInstallHintDismissed] = useState(false);
  const openInstaller = async (directDownload = false) => {
    if (openingInstallerRef.current) return;
    openingInstallerRef.current = true;
    setOpeningInstaller(true);
    setInstallerError("");
    try {
      await api.openChatgptInstaller(directDownload);
      setWaitingForChatgptInstall(matching?.installations.length === 0);
    } catch (error) {
      setInstallerError(errorText(error));
    } finally {
      openingInstallerRef.current = false;
      setOpeningInstaller(false);
    }
  };
  const [versionOpen, setVersionOpen] = useState(false);
  const [detectingRuntime, setDetectingRuntime] = useState(false);
  const [runtimeMessage, setRuntimeMessage] = useState("");
  const [versionPending, setVersionPending] = useState(false);
  const [versionDraft, setVersionDraft] = useState<Matching | null>(null);
  const versionOpenRef = useRef(false);
  versionOpenRef.current = versionOpen;
  const acceptVersionMatch = useCallback((data: Matching) => {
    setRuntimeMessage("");
    if (versionOpenRef.current) setVersionDraft(data);
    else setMatching(data);
  }, []);
  const closeVersion = () => {
    versionOpenRef.current = false;
    if (versionDraft) setMatching(versionDraft);
    setVersionDraft(null);
    setVersionOpen(false);
  };
  const [expanded, setExpanded] = useState(initialDraft.current?.expanded ?? false);
  const [availableModels, setAvailableModels] = useState<string[]>([]);
  const [modelStatus, setModelStatus] = useState("");
  const [modelsLoading, setModelsLoading] = useState(false);
  const [modelRefresh, setModelRefresh] = useState(0);
  const [allowSavedKeyRefresh, setAllowSavedKeyRefresh] = useState(false);
  const [page, setPage] = useState<"config" | "success" | "history">("config");
  const [restartingChatgpt, setRestartingChatgpt] = useState(false);
  const selectedTool = toolTabs.find(tool => tool.id === activeTool)!;
  const [preview, setPreview] = useState(initialDraft.current?.preview ?? "");
  const [previewError, setPreviewError] = useState(initialDraft.current?.previewError ?? "");
  const [previewPending, setPreviewPending] = useState(true);
  useEffect(() => {
    if (!initializing && !previewPending) restoringDraft.current = false;
  }, [initializing, previewPending]);
  const [backups, setBackups] = useState<Backup[]>([]);
  const [selectedBackup, setSelectedBackup] = useState<BackupPreview | null>(
    null,
  );
  const [dialogError, setDialogError] = useState("");
  const successTitle = useRef<HTMLHeadingElement>(null);
  const historyTitle = useRef<HTMLHeadingElement>(null);
  const busyRef = useRef(true);
  const keepRef = useRef(false);
  const incomingQueued = useRef(false);
  const drainIncoming = useRef<() => void>(() => {});
  keepRef.current = keep;
  const acceptInspection = useCallback((data: Inspection, source: "saved" | "configured" = "saved") => {
    const useSavedGateway = isClaude || source === "configured" || isBeiApiGateway(data.baseUrl);
    const formBaseUrl = (useSavedGateway && data.baseUrl) || defaultBase;
    setInspection(data);
    setSelectedChannel(undefined);
    setApiKey(data.apiKey || "");
    setVisibleKey(false);
    loadedKey.current = data.apiKey && data.baseUrl ? { value: data.apiKey, baseUrl: formBaseUrl } : null;
    setAllowSavedKeyRefresh(false);
    setBaseUrl(formBaseUrl);
    setModel(data.model || defaultModel);
    setSpeed(configuredSpeed(data.serviceTier));
    setMapping(Object.fromEntries(Object.entries(data.mapping || {}).filter(([, value]) => value && value !== data.model)));
    setKeep(data.keepOfficialLogin);
    keepRef.current = data.keepOfficialLogin;
    const draft = initialDraft.current;
    initialDraft.current = undefined;
    if (draft) {
      setApiKey(draft.apiKey);
      setBaseUrl(draft.baseUrl);
      setModel(draft.model);
      setSpeed(draft.speed);
      setMapping(draft.mapping);
      setKeep(draft.keep);
      if (draft.inspection.file === data.file) setSelectedChannel(draft.selectedChannel);
      keepRef.current = draft.keep;
      setExpanded(draft.expanded);
    }
    document.body.dataset.platform =
      data.platform === "macos" ? "darwin" : data.platform;
  }, [defaultBase, defaultModel, isClaude]);
  useEffect(() => {
    if (inspection) drafts.current[activeTool] = { apiKey, baseUrl, model, speed, mapping, keep, selectedChannel, expanded, inspection, matching, preview, previewError };
  }, [inspection, activeTool, apiKey, baseUrl, model, speed, mapping, keep, selectedChannel, expanded, matching, preview, previewError, drafts]);
  const changeBaseUrl = (value: string) => {
    setAllowSavedKeyRefresh(false);
    setPreviewPending(true);
    setBaseUrl(value);
  };
  const completed = useCallback(
    async (outcome?: Outcome) => {
      setApiKey("");
      setVisibleKey(false);
      setPage("success");
      setVersionOpen(false);
      setVersionDraft(null);
      setSelectedBackup(null);
      acceptInspection(await api.inspect(), "configured");
      setMatching(await api.check());
      if (outcome?.warning) setStatus(outcome.warning);
    },
    [acceptInspection, api],
  );
  const run = useCallback(
    async (
      action: () => Promise<void>,
      inDialog = false,
      clearStatus = true,
    ) => {
      if (busyRef.current) return;
      busyRef.current = true;
      setBusy(true);
      if (clearStatus) {
        setStatus("");
        setStatusSuccess(false);
      }
      setDialogError("");
      try {
        await action();
      } catch (error) {
        setStatusSuccess(false);
        (inDialog ? setDialogError : setStatus)(errorText(error));
      } finally {
        busyRef.current = false;
        setBusy(false);
        if (incomingQueued.current) drainIncoming.current();
      }
    },
    [],
  );
  const runFileAction = (action: () => Promise<void>) => void run(async () => {
    setFileError("");
    try {
      await action();
    } catch (error) {
      setFileError(errorText(error));
    }
  });
  const applyLoginPreference = (enabled: boolean) => {
    setPreviewPending(true);
    setLoginPreviewPending(true);
    setKeep(enabled);
    keepRef.current = enabled;
    setActionTooltip(null);
  };
  const changeLoginPreference = (enabled: boolean) => {
    if (!enabled) {
      applyLoginPreference(false);
      return;
    }
    setActionTooltip(null);
    void run(async () => {
      if (await api.hasOfficialLogin()) applyLoginPreference(true);
      else setOfficialLoginConfirmOpen(true);
    }, false, false);
  };
  const applyChannel = useCallback(async (channel: "api" | "official") => {
    setChannelSwitching(true);
    try {
      try {
        await api.switchChannel(channel);
      } catch (error) {
        if (errorText(error) === "请先完成 API 密钥配置。") {
          setStatus(apiKey.trim() ? configureFirstNotice : "请输入 API 密钥。");
          return;
        }
        throw error;
      }
      // A channel switch only changes routing; preserve unsaved form edits.
      setSelectedChannel(channel);
      setInspection(await api.inspect());
      setStatusSuccess(true);
      setStatus("切换成功，新对话生效");
      setSuccessNoticeId(value => value + 1);
    } finally {
      setChannelSwitching(false);
    }
  }, [api, apiKey]);
  const switchChannel = (channel: "api" | "official") => {
    void run(async () => {
      if (channel === "official") {
        const login = await api.officialLoginStatus();
        if (login.status !== "chatgpt") {
          setOfficialLogin(login);
          return;
        }
      }
      await applyChannel(channel);
    });
  };
  const finishOfficialSwitch = useCallback(async (showMissingLogin = false) => {
    const login = await api.officialLoginStatus();
    if (login.status !== "chatgpt") {
      setOfficialLogin(login);
      if (showMissingLogin) setDialogError("当前配置目录仍未检测到 ChatGPT 登录，请重试。");
      return;
    }
    await applyChannel("official");
    setOfficialLogin(null);
  }, [api, applyChannel]);
  const officialLoginDialogOpen = officialLogin !== null;
  useEffect(() => {
    if (!officialLoginDialogOpen) return;
    const checkOnReturn = () => void run(finishOfficialSwitch, true, false);
    window.addEventListener("focus", checkOnReturn);
    return () => window.removeEventListener("focus", checkOnReturn);
  }, [finishOfficialSwitch, officialLoginDialogOpen, run]);
  const loginAndSwitch = () => void run(async () => {
    setOfficialLoginRunning(true);
    try {
      if (!await api.loginOfficial()) {
        setOfficialLogin(null);
        return;
      }
    } finally {
      setOfficialLoginRunning(false);
    }
    await finishOfficialSwitch(true);
  }, true);
  const switchSpeed = (next: Speed) => {
    if (next === speed) return;
    void run(async () => {
      setSpeedSwitching(true);
      try {
        await api.switchSpeed(next);
        // Only refresh saved state; keep other unsaved form edits.
        setInspection(await api.inspect());
        setPreviewPending(true);
        setSpeed(next);
        setStatusSuccess(true);
        setStatus("切换成功，新对话生效");
        setSuccessNoticeId(value => value + 1);
      } finally {
        setSpeedSwitching(false);
      }
    });
  };
  const switchTransport = (supportsWebsockets: boolean) => {
    void run(async () => {
      setTransportSwitching(true);
      try {
        await api.switchTransport(supportsWebsockets);
        // Refresh saved state without replacing unsaved key, model or URL edits.
        setInspection(await api.inspect());
        setStatusSuccess(true);
        setStatus("切换成功，新对话生效");
        setSuccessNoticeId(value => value + 1);
      } finally {
        setTransportSwitching(false);
      }
    });
  };
  drainIncoming.current = () => {
    if (busyRef.current) {
      incomingQueued.current = true;
      return;
    }
    incomingQueued.current = false;
    void run(
      async () => {
        const result = await api.incoming(keepRef.current);
        if (result) {
          setStatus("");
          await completed(result);
        }
      },
      false,
      false,
    );
  };
  useEffect(() => {
    let active = true;
    const subscription = listen("incoming-changed", () =>
      drainIncoming.current(),
    );
    void (async () => {
      try {
        const data = await api.inspect();
        if (active) acceptInspection(data);
      } catch (error) {
        if (active) setStatus(errorText(error));
      }
      await getCurrentWindow()
        .show()
        .catch(() => {});
      try {
        // Tab remounts reuse the backend template cache; installation polling stays forced.
        const info = await api.check();
        if (active) setMatching(info);
      } catch (error) {
        if (active) setStatus(errorText(error));
      } finally {
        if (active) {
          busyRef.current = false;
          setInitializing(false);
          setBusy(false);
          drainIncoming.current();
        }
        await getCurrentWindow()
          .show()
          .catch(() => {});
      }
    })();
    return () => {
      active = false;
      void subscription.then((unlisten) => unlisten());
    };
  }, [acceptInspection, api, isClaude]);
  useEffect(() => {
    let active = true;
    // Keep the previous layout while IPC produces the replacement preview.
    // Clearing it here collapses the page and clamps WebKit's scroll position.
    setPreviewPending(true);
    setPreviewError("");
    void api.preview(baseUrl, model, keep, selectedChannel, mapping, speed).then(
      (value) => {
        if (active) {
          setPreview(value);
          setPreviewChannel(inspection?.modelChannel ?? "api");
          setPreviewPending(false);
          setLoginPreviewPending(false);
        }
      },
      (error) => {
        if (active) {
          setPreviewError(errorText(error));
          setPreviewChannel(inspection?.modelChannel ?? "api");
          setPreviewPending(false);
          setLoginPreviewPending(false);
        }
      },
    );
    return () => {
      active = false;
    };
  }, [baseUrl, model, speed, keep, selectedChannel, matching?.modelClientVersion, matching?.template?.digest, inspection?.modelChannel, inspection?.hasKey, inspection?.supportsWebsockets, inspection?.file, mapping, api]);
  useEffect(() => {
    if (!waitingForChatgptInstall) return;
    let active = true;
    let checking = false;
    const poll = async () => {
      if (checking || busyRef.current || versionOpenRef.current) return;
      checking = true;
      try {
        const info = await api.check(null, true);
        if (!active || busyRef.current || versionOpenRef.current) return;
        setMatching(info);
        if (info.installations.length > 0) {
          setWaitingForChatgptInstall(false);
        }
      } catch {
        // The Store may still be installing or the app may be offline.
      } finally {
        checking = false;
      }
    };
    void poll();
    const onFocus = () => void poll();
    window.addEventListener("focus", onFocus);
    const timer = window.setInterval(() => void poll(), 10_000);
    return () => {
      active = false;
      window.clearInterval(timer);
      window.removeEventListener("focus", onFocus);
    };
  }, [waitingForChatgptInstall]);
  useEffect(() => {
    let active = true;
    setAvailableModels([]);
    setModelStatus("");
    setModelsLoading(false);
    if (!expanded) return;
    if (!apiKey) {
      setModelStatus("填写密钥后可获取模型列表。");
      return;
    }
    const saved = loadedKey.current;
    if (!allowSavedKeyRefresh && saved && apiKey === saved.value &&
        baseUrl.trim().replace(/\/+$/, "") !== saved.baseUrl.replace(/\/+$/, "")) {
      setModelStatus("点击刷新可获取新地址的模型列表。");
      return;
    }
    if (!matching?.modelClientVersion) {
      setModelStatus("请先选择 ChatGPT 版本。");
      return;
    }
    setModelsLoading(true);
    const timer = setTimeout(() => {
      void api.models(apiKey, baseUrl).then(
        (models) => {
          if (active) {
            setAvailableModels(models);
            setModelStatus(models.length ? "" : "未获取到模型列表。");
            setModelsLoading(false);
          }
        },
        (e) => {
          if (active) {
            setModelStatus(errorText(e));
            setModelsLoading(false);
          }
        },
      );
    }, 400);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [
    expanded,
    apiKey,
    baseUrl,
    inspection?.file,
    inspection?.hasKey,
    matching?.modelClientVersion,
    modelRefresh,
    allowSavedKeyRefresh,
  ]);
  useEffect(() => {
    if (page === "success") successTitle.current?.focus();
    if (page === "history") historyTitle.current?.focus();
  }, [page]);
  const showBackup = (id: string) =>
    void run(async () => {
      setSelectedBackup(await api.backupPreview(id));
    });
  const restoreBackup = (id: string, inDialog = false) =>
    void run(async () => {
      const result = await api.restore(id);
      if (!result.canceled) {
        setSelectedBackup(null);
        setBackups(await api.backups());
        acceptInspection(await api.inspect());
        setVisibleKey(false);
      }
    }, inDialog);
  const statusKeyError = page === "config" && !statusSuccess && isKeyError(status);
  const keyError = page === "config" && statusKeyError ? status : "";
  const footerStatus = statusKeyError ? "" : status;
  const disabled = busy || !inspection;
  const supportsWebsockets = inspection?.supportsWebsockets ?? true;
  const channelUpdating = channelSwitching || transportSwitching || speedSwitching || (!!inspection && previewChannel !== undefined && previewChannel !== inspection.modelChannel);
  const applyReady = !!(apiKey.trim() && baseUrl.trim() && model.trim() && matching && !matching.needsSelection && !versionPending && (!previewPending || channelUpdating || loginPreviewPending) && preview && !previewError);
  const softwareUpdate = useSoftwareUpdate({ busy, run });
  const selectedVersion = matching?.selection.mode === "manual" ? matching.selection
    : matching?.selection.mode === "installed" ? matching.installations.find(item => matching.selection.mode === "installed" && item.id === matching.selection.id)
    : matching?.installations.find(item => item.kind === "cli" && !!item.runtimeVersion)
      ?? matching?.installations.find(item => !!item.runtimeVersion)
      ?? matching?.installations.find(item => item.kind === "desktop")
      ?? matching?.installations[0];
  const selectedVersionLabel = selectedVersion ? installationLabel(selectedVersion) : "未检测到已安装版本";
  const kernelVersionMissing = !isClaude
    && selectedVersion?.kind === "desktop"
    && !selectedVersion.runtimeVersion;
  const retryRuntime = () => void run(async () => {
    setDetectingRuntime(true);
    setRuntimeMessage("");
    try {
      const result = await api.check(null, true);
      acceptVersionMatch(result);
      setVersionPending(false);
      if (result.installations.some(item => item.kind === "desktop" && !item.runtimeVersion)) {
        setRuntimeMessage("仍未读到桌面版内核版本，请保持 ChatGPT 打开后再试。");
      } else if (result.modelClientVersion && result.installations.some(item => item.kind === "desktop") && !expanded && !versionOpenRef.current) {
        setStatusSuccess(true);
        setStatus(`已检测到内核 ${result.modelClientVersion}`);
        setSuccessNoticeId(value => value + 1);
      }
    } catch (error) {
      setRuntimeMessage(errorText(error));
    } finally {
      setDetectingRuntime(false);
    }
  });
  const retryButton = (
    <button type="button" className="text-button" disabled={busy || versionPending} onClick={retryRuntime}>
      {detectingRuntime ? "正在检测…" : "重新检测"}
    </button>
  );
  const hasCli = !!matching?.installations.some(item => item.kind === "cli");
  const hasDesktop = !!matching?.installations.some(item => item.kind === "desktop");
  const canRestartChatgpt = !isClaude && hasDesktop;
  const missingDesktop = !isClaude && !!matching && !hasDesktop && (inspection?.platform === "windows" || inspection?.platform === "macos");
  const installerLabel = inspection?.platform === "windows" ? "安装桌面版" : "下载桌面版";
  const needsVersionNotice = !!(matching?.needsSelection || (versionPending && !versionOpen));
  const missingClaude = isClaude && !!matching && !matching.installations.length;
  const showInstallHint = page === "config" && (missingClaude ? !claudeInstallHintDismissed : missingDesktop && hasCli && !installHintDismissed) && !footerStatus && !installerError && !needsVersionNotice;
  const showRuntimeHint = page === "config" && kernelVersionMissing && !versionPending && !versionOpen
    && !footerStatus && !installerError && (!expanded || !!runtimeMessage);
  const showNotice = !!(showRuntimeHint || footerStatus || installerError || needsVersionNotice || showInstallHint);
  const noticeKind = footerStatus ? (statusSuccess ? "success" : footerStatus === configureFirstNotice ? "info" : "error") : (installerError || (needsVersionNotice && !showRuntimeHint) ? "error" : "info");
  const closeNotice = () => {
    if (footerStatus) { setStatus(""); setStatusSuccess(false); }
    else if (installerError) setInstallerError("");
    else if (showInstallHint) {
      if (isClaude) { setClaudeInstallHintDismissed(true); return; }
      setInstallHintDismissed(true);
      try { localStorage.setItem("codexbei.desktop-install-hint-dismissed", "true"); } catch { /* Keep dismissal for this session. */ }
    }
  };
  return (
    <>
      <header className="app-header" data-history={page === "history" || undefined}>
        {page === "history" ? (
          <div className="brand-row" data-tauri-drag-region />
        ) : (
          <div className="brand-row" data-tauri-drag-region>
            <div className="brand">
              <img className="logo" src={brand} alt="" />
              CodexBei
            </div>
            <div className="toolbar-actions">
              <ToolTabs activeTool={activeTool} onChange={setActiveTool} disabled={busy && !initializing} />
              <AppSettings baseUrl={baseUrl} theme={<ThemeSelector />} updateAvailable={softwareUpdate.available}
                isWindows={!isClaude && (inspection?.platform === "windows" || (!inspection && /Win/i.test(navigator.platform)))}
                updatePrompt={softwareUpdate.prompt} updateRow={softwareUpdate.row} historyBusy={busy} onOpenHistory={() => void run(async () => {
                  setBackups(await api.backups());
                  setPage("history");
                })} />
            </div>
          </div>
        )}
      </header>
      {page === "history" && softwareUpdate.prompt}
      <div className="content-scroll" onScrollCapture={() => setActionTooltip(null)}>
        <main className={page !== "history" ? "config-main" : undefined} data-restore-ready={restoringDraft.current && !!apiKey.trim() && !!preview && !previewError && !!matching && !matching.needsSelection || undefined} data-restoring={(initializing || previewPending) && restoringDraft.current || undefined} data-channel-updating={channelUpdating || undefined} data-has-key={!!apiKey} data-has-base-url={!!baseUrl} data-template-update={!!matching?.templateUpdateAvailable}>
          {page !== "history" ? (
            <div id="configuration-page">
              <section
                id={`${activeTool}-panel`}
                role="tabpanel"
                aria-labelledby={`${activeTool}-tab`}
              >
                {page === "success" ? (
                  <div id="success">
                    <div className="success-icon">
                      <CheckIcon />
                    </div>
                    <h1 ref={successTitle} id="success-title" tabIndex={-1}>
                      配置完成
                    </h1>
                    <p>
                      {isClaude ? "Claude Code 配置已保存，新会话生效。" : hasCli && !hasDesktop ? "Codex CLI 配置已保存，新会话生效。" : "重启 ChatGPT 即可使用。"}
                    </p>
                    <div className="success-actions">
                      <button className={canRestartChatgpt ? "secondary" : "primary"} id="done" disabled={restartingChatgpt} onClick={() => setPage("config")}>
                        完成
                      </button>
                      {canRestartChatgpt && (
                        <button className="primary" disabled={busy} onClick={() => void run(async () => {
                          setRestartingChatgpt(true);
                          try {
                            await api.restartChatgpt();
                            setPage("config");
                            setStatusSuccess(true);
                            setStatus("GPT 已重新打开。");
                            setSuccessNoticeId(value => value + 1);
                          } finally {
                            setRestartingChatgpt(false);
                          }
                        })}>
                          {restartingChatgpt ? "重启中…" : "重启ChatGPT"}
                        </button>
                      )}
                    </div>
                  </div>
                ) : (
                  <form
                    id="configure"
                    aria-busy={busy}
                    onSubmit={(event) => {
                      event.preventDefault();
                      void run(async () => {
                        setConfiguring(true);
                        try {
                          const result = await api.configure(
                            { apiKey, baseUrl, model },
                            keep,
                            mapping,
                            selectedChannel,
                            speed,
                          );
                          await completed(result);
                        } finally {
                          setConfiguring(false);
                        }
                      });
                    }}
                  >
                    {!isClaude && matching && !matching.installations.length ? (
                      <div className="config-card install-card">
                        <div className="install-card-icon"><img className={selectedTool.iconClass} src={selectedTool.icon} alt="" /></div>
                        <h2 className="config-title">未检测到 {selectedTool.name}</h2>
                        <p className="install-card-message">
                          请先下载安装 ChatGPT 桌面版，完成后开放配置功能。
                        </p>
                        <div className="install-card-actions">
                          <button
                            type="button"
                            className="primary install-card-action"
                            disabled={openingInstaller}
                            onClick={() => void openInstaller()}
                          >
                            {inspection?.platform === "windows" ? "微软商店下载" : "下载桌面版"}
                          </button>
                          {inspection?.platform === "windows" && (
                            <button type="button" className="secondary install-card-action" disabled={openingInstaller} onClick={() => void openInstaller(true)}>
                              下载安装程序
                            </button>
                          )}
                        </div>
                      </div>
                    ) : (
                    <div className="config-card">
                      <div className="provider-row">
                        <div className="provider-info">
                          <h2 className="config-title">
                            <img className={selectedTool.iconClass} src={selectedTool.icon} alt="" />
                            配置 {selectedTool.name}
                          </h2>
                        </div>
                        <button
                          id="toggle-settings"
                          type="button"
                          className="text-button settings-toggle"
                          aria-expanded={expanded}
                          aria-controls="settings"
                          onClick={() => setExpanded(value => !value)}
                        >
                          <SettingsIcon />
                          {expanded ? "更少设置" : "更多设置"}
                        </button>
                      </div>
                      <div className="credential-field">
                        <div className="label-row">
                          <label htmlFor="key">API 密钥</label>
                        </div>
                        <div className="key-control">
                          <input
                            id="key"
                            type={visibleKey ? "text" : "password"}
                            value={apiKey}
                            onChange={(e) => {
                              setApiKey(e.target.value);
                              if (isKeyError(status)) setStatus("");
                            }}
                            autoComplete="off"
                            spellCheck={false}
                            required
                            disabled={disabled}
                            aria-describedby={keyError ? "key-help" : undefined}
                            aria-invalid={!!keyError}
                            aria-errormessage={keyError ? "key-help" : undefined}
                          />
                          <div className="key-actions">
                            <button
                              type="button"
                              id="toggle-key"
                              className="key-action"
                              disabled={disabled || !apiKey}
                              aria-label={visibleKey ? "隐藏密钥" : "显示密钥"}
                              aria-pressed={visibleKey}
                              onClick={() => setVisibleKey((v) => !v)}
                            >
                              {visibleKey ? <EyeOffIcon /> : <EyeIcon />}
                            </button>
                            <button
                              type="button"
                              id="clear-key"
                              className="key-action"
                              disabled={disabled || !apiKey}
                              aria-label="清空输入的密钥"
                              onClick={() => {
                                setApiKey("");
                                setVisibleKey(false);
                                if (isKeyError(status)) setStatus("");
                              }}
                            >
                              <CloseIcon />
                            </button>
                          </div>
                        </div>
                        <p id="key-help" className={`field-feedback${keyError ? " error" : ""}`} role="status" aria-live="polite">
                          {keyError || ""}
                        </p>
                      </div>
                      <div id="settings" className="settings-collapse" data-expanded={expanded}
                        aria-hidden={!expanded} ref={element => { if (element) element.inert = !expanded; }}>
                        <div className="settings-clip">
                          <div className="settings-body">
                            <label htmlFor="base-url">API 地址</label>
                            <ApiAddressPicker id="base-url" codex={!isClaude} clearId="clear-base-url"
                              value={baseUrl} onChange={changeBaseUrl} disabled={disabled} />
                            <p className="field-feedback" aria-hidden="true" />
                            <div className="label-row model-label">
                              <label htmlFor="model">模型</label>
                              <button
                                type="button"
                                id="refresh-models"
                                className="text-button"
                                disabled={disabled || modelsLoading}
                                aria-busy={modelsLoading || busy}
                                title="刷新可选模型，点击一键配置后保存"
                                onClick={() => void run(async () => {
                                  setAllowSavedKeyRefresh(true);
                                  setModelRefresh(v => v + 1);
                                })}
                              >
                                {modelsLoading ? "刷新中…" : "刷新"}
                              </button>
                            </div>
                            <ModelPicker
                              value={model}
                              options={availableModels}
                              onChange={(value) => {
                                setPreviewPending(true);
                                setModel(value);
                              }}
                              disabled={disabled}
                            />
                            <p
                              id="models-help"
                              className="field-feedback"
                              role="status"
                              title={modelStatus || undefined}
                            >
                              {modelStatus}
                            </p>
                            {isClaude && (["opus", "sonnet", "haiku"] as const).map(tier => (
                              <div key={tier}>
                                <label htmlFor={`mapping-${tier}`}>{tier[0].toUpperCase() + tier.slice(1)} 模型</label>
                                <Select id={`mapping-${tier}`} aria-label={`${tier[0].toUpperCase() + tier.slice(1)} 模型`} value={mapping[tier] || ""} disabled={disabled}
                                  onChange={event => { setPreviewPending(true); setMapping(value => ({...value, [tier]: event.target.value || undefined})); }}>
                                  <option value="">跟随所选模型</option>
                                  {[...new Set([model, mapping[tier], ...availableModels].filter((v): v is string => !!v))].map(value => <option key={value} value={value}>{value}</option>)}
                                </Select>
                                <p className="field-feedback" aria-hidden="true" />
                              </div>
                            ))}
                            <label htmlFor="target">配置文件</label>
                            <div className="path-row">
                              <input
                                id="target"
                                aria-describedby={fileError ? "file-error" : undefined}
                                value={displayPath(inspection?.file)}
                                title={displayPath(inspection?.file)}
                                readOnly
                              />
                              <button
                                id="open-config"
                                type="button"
                                className="secondary"
                                disabled={busy}
                                onClick={() => runFileAction(() => api.openConfigFile())}
                              >
                                打开
                              </button>
                              <button
                                id="choose"
                                type="button"
                                className="secondary"
                                disabled={busy}
                                onClick={() =>
                                  runFileAction(async () => {
                                    acceptInspection(await api.choose());
                                    setVisibleKey(false);
                                  })
                                }
                              >
                                更改
                              </button>
                            </div>
                            <p id="file-error" ref={fileErrorRef} className="field-feedback error file-error" role="alert">{fileError}</p>
                            <p className="preview-heading">配置预览</p>
                            <div id="preview" aria-busy={previewPending}>
                              <div className="preview-meta">
                                <div className="version-row">
                                  <span id="version-info" className="connection" title={selectedVersionLabel}>
                                    {selectedVersionLabel}
                                  </span>
                                  {missingDesktop && (
                                    <button
                                      type="button"
                                      className="text-button"
                                      disabled={openingInstaller}
                                      onClick={() => void openInstaller()}
                                    >
                                      {installerLabel}
                                    </button>
                                  )}
                                  {kernelVersionMissing && expanded && retryButton}
                                  {!isClaude && <button
                                    type="button"
                                    id="change-version"
                                    className="text-button"
                                    aria-expanded={versionOpen}
                                    aria-haspopup="dialog"
                                    disabled={busy}
                                    onClick={() => setVersionOpen(true)}
                                  >
                                    选择 ChatGPT 版本
                                  </button>}
                                </div>
                                {!isClaude && <div className="template-version-row">
                                  <p id="preview-version" className="preview-version">
                                    {matching?.offline ? (
                                      <>本地模板 {matching.latestTemplate ? `v${matching.latestTemplate.version}` : matching.template ? `v${matching.template.version}` : "未获取"} · 暂时无法检查更新</>
                                    ) : (
                                      <>配置模板：当前 {matching?.template ? `v${matching.template.version}` : "未获取"}
                                        {" · 最新 "}{matching?.latestTemplate ? `v${matching.latestTemplate.version}` : "未获取"}</>
                                    )}
                                  </p>
                                  <button
                                    type="button"
                                    id="update-template"
                                    className="text-button template-update"
                                    disabled={busy || versionPending || !matching?.templateUpdateAvailable}
                                    aria-label={matching?.templateUpdateAvailable ? "更新配置模板，有可用更新" : "更新配置模板"}
                                    title={matching?.templateUpdateAvailable ? "更新配置模板与预览" : "暂无可用的配置模板更新"}
                                    onClick={() =>
                                      void run(async () =>
                                        setMatching(await api.updateTemplate()),
                                      )
                                    }
                                  >
                                    更新配置模板
                                    {matching?.templateUpdateAvailable && (
                                      <span className="template-update-dot" aria-hidden="true" />
                                    )}
                                  </button>
                                </div>}
                              </div>
                              <pre id="preview-code" aria-label="配置预览">
                                {previewError || preview}
                              </pre>
                            </div>
                          </div>
                        </div>
                      </div>
                      <div className="action-row">
                        {!isClaude && <div className="action-options">
                          <label className="login-option">
                            <input
                              id="keep-official-login"
                              type="checkbox"
                              checked={keep}
                              onChange={(e) => changeLoginPreference(e.target.checked)}
                              disabled={disabled}
                            />
                            保留官方登录
                          </label>
                          <div className="channel-option">
                            <div
                              id="model-channel"
                              className="channel-segments"
                              data-channel={inspection?.modelChannel ?? "api"}
                              role="radiogroup"
                              aria-label="提供商"
                              aria-busy={channelUpdating}
                              aria-disabled={disabled}
                              aria-describedby={actionTooltip === "provider" ? "provider-tooltip" : undefined}
                              tabIndex={0}
                              onMouseEnter={() => setActionTooltip("provider")}
                              onMouseLeave={() => setActionTooltip(null)}
                              onFocus={() => setActionTooltip("provider")}
                              onBlur={(event) => {
                                if (!event.currentTarget.contains(event.relatedTarget)) setActionTooltip(null);
                              }}
                              onKeyDown={(event) => {
                                if (event.key === "Escape") setActionTooltip(null);
                              }}
                            >
                              {([
                                ["api", "API"],
                                ["official", "官方"],
                              ] as const).map(([channel, label]) => (
                                <label className="channel-segment" key={channel}>
                                  <input
                                    type="radio"
                                    name="model-channel"
                                    value={channel}
                                    checked={(inspection?.modelChannel ?? "api") === channel}
                                    disabled={disabled}
                                    onChange={() => switchChannel(channel)}
                                  />
                                  <span>{label}</span>
                                </label>
                              ))}
                              {actionTooltip === "provider" && (
                                <span id="provider-tooltip" className="channel-tooltip" role="tooltip">
                                  提供商
                                </span>
                              )}
                            </div>
                          </div>
                          <div className="channel-option transport-option">
                            <div
                              id="transport-protocol"
                              className="channel-segments"
                              data-channel={supportsWebsockets ? "ws" : "http"}
                              role="radiogroup"
                              aria-label="传输协议"
                              aria-busy={transportSwitching}
                              aria-disabled={disabled || !inspection?.baseUrl}
                              aria-describedby={actionTooltip === "transport" ? "transport-tooltip" : undefined}
                              tabIndex={!inspection?.baseUrl ? 0 : undefined}
                              onMouseEnter={() => setActionTooltip("transport")}
                              onMouseLeave={() => setActionTooltip(null)}
                              onFocus={() => setActionTooltip("transport")}
                              onBlur={(event) => {
                                if (!event.currentTarget.contains(event.relatedTarget)) setActionTooltip(null);
                              }}
                              onKeyDown={(event) => {
                                if (event.key === "Escape") setActionTooltip(null);
                              }}
                            >
                              {([
                                [true, "WS"],
                                [false, "HTTP"],
                              ] as const).map(([enabled, label]) => (
                                <label className="channel-segment" key={label}>
                                  <input
                                    type="radio"
                                    name="transport-protocol"
                                    value={label.toLowerCase()}
                                    checked={supportsWebsockets === enabled}
                                    disabled={disabled || !inspection?.baseUrl}
                                    onChange={() => switchTransport(enabled)}
                                  />
                                  <span>{label}</span>
                                </label>
                              ))}
                              {actionTooltip === "transport" && (
                                <span id="transport-tooltip" className="channel-tooltip" role="tooltip">
                                  传输协议
                                </span>
                              )}
                            </div>
                          </div>
                          <div className="channel-option speed-option">
                            <div id="speed" className="channel-segments" data-channel={speed}
                              role="radiogroup" aria-label="速度" aria-disabled={disabled} aria-busy={speedSwitching}
                              aria-describedby={actionTooltip === "speed" ? "speed-tooltip" : undefined}
                              onMouseEnter={() => setActionTooltip("speed")}
                              onMouseLeave={() => setActionTooltip(null)}
                              onFocus={() => setActionTooltip("speed")}
                              onBlur={event => {
                                if (!event.currentTarget.contains(event.relatedTarget)) setActionTooltip(null);
                              }}
                              onKeyDown={event => {
                                if (event.key === "Escape") setActionTooltip(null);
                              }}>
                              {([["standard", "标准"], ["fast", "Fast"]] as const).map(([value, label]) => (
                                <label className="channel-segment" key={value}>
                                  <input type="radio" name="speed" value={value} checked={speed === value}
                                    disabled={disabled}
                                    onChange={() => switchSpeed(value)} />
                                  <span>{label}</span>
                                </label>
                              ))}
                              {actionTooltip === "speed" && (
                                <span id="speed-tooltip" className="channel-tooltip" role="tooltip">
                                  速度
                                </span>
                              )}
                            </div>
                          </div>
                        </div>}
                        <button
                          id="apply"
                          data-ready={applyReady}
                          data-login-preview-pending={loginPreviewPending && !busy || undefined}
                          type="submit"
                          className="primary"
                          disabled={disabled || !applyReady || previewPending}
                        >
                          {configuring ? "处理中…" : "一键配置"}
                        </button>
                      </div>
                    </div>
                    )}
                  </form>
                )}
                {page === "config" && inspection && <QuotaCard inspection={inspection} tool={activeTool} />}
              </section>
            </div>
          ) : (
            <section id="history-page" aria-labelledby="history-title">
              <div className="history-page-header">
                <button
                  id="back-to-config"
                  className="history-back"
                  disabled={busy}
                  aria-label="返回配置"
                  onClick={() => setPage("config")}
                >
                  <ChevronLeftIcon />
                </button>
                <h1 id="history-title" tabIndex={-1} ref={historyTitle}>
                  历史备份
                </h1>
                <button
                  className="text-button"
                  disabled={busy}
                  onClick={() =>
                    void run(async () => setBackups(await api.backups()))
                  }
                >
                  刷新
                </button>
              </div>
              <p className="history-description">
                保留最近 10 份备份，可查看或还原历史配置。
              </p>
              <div id="backups">
                {backups.length ? (
                  backups.map((backup) => (
                    <div className="backup" key={backup.id}>
                      <div>
                        <div className="backup-heading">
                          <p>{date(backup.created)}</p>
                          {backup.keepOfficialLogin && <span className="backup-login-badge">保留官方登录</span>}
                        </div>
                        {backup.baseUrl && <p className="backup-detail">{backup.baseUrl}</p>}
                      </div>
                      <div className="backup-actions">
                        <button
                          className="secondary"
                          disabled={busy}
                          onClick={() => showBackup(backup.id)}
                        >
                          查看
                        </button>
                        <button
                          className="secondary"
                          disabled={busy}
                          onClick={() => restoreBackup(backup.id)}
                        >
                          还原
                        </button>
                      </div>
                    </div>
                  ))
                ) : (
                  <p className="empty">暂无备份</p>
                )}
              </div>
            </section>
          )}
        </main>
      </div>
      {!footerStatus && installerError ? <InstallerErrorNotice key={installerError} message={installerError} onClose={closeNotice} /> :
      <StatusNotice visible={showNotice} kind={noticeKind}
        onClose={footerStatus || showInstallHint ? closeNotice : undefined}>
        {footerStatus || (showRuntimeHint ? (
          <>
            <span>{runtimeMessage || "已检测到桌面版，暂未读到内核版本。"}</span>
            {!expanded && retryButton}
          </>
        ) : needsVersionNotice ? (
          <>
            {versionPending && !versionOpen ? "请完成版本匹配。" : "没有匹配的配置模板。"}{" "}
            <button type="button" className="text-button" onClick={() => setVersionOpen(true)}>选择版本</button>
          </>
        ) : showInstallHint && (
          isClaude ? <>
            <span>未检测到 Claude Code，可先保存配置，安装后新会话生效。</span>
            <button type="button" className="text-button" disabled={busy} onClick={() => void run(() => api.openClaudeInstaller())}>安装指南</button>
          </> : <>
            <span>未检测到桌面版，Codex CLI 可正常配置</span>
            <button type="button" className="text-button" disabled={openingInstaller} onClick={() => void openInstaller()}>{installerLabel}</button>
          </>
        ))}
      </StatusNotice>}
      <Modal id="official-login-confirm" title="开启保留官方登录"
        descriptionId="official-login-confirm-description"
        open={officialLoginConfirmOpen} onClose={() => setOfficialLoginConfirmOpen(false)}>
        <p id="official-login-confirm-description">当前未检测到官方账号，是否仍要开启“保留官方登录”？</p>
        <div className="modal-actions">
          <button type="button" className="secondary" onClick={() => {
            setOfficialLoginConfirmOpen(false);
            applyLoginPreference(true);
          }}>仍要开启</button>
          <button type="button" className="primary" onClick={() => setOfficialLoginConfirmOpen(false)}>保持关闭</button>
        </div>
      </Modal>
      <Modal id="official-channel-confirm" title="切换到官方"
        descriptionId="official-channel-confirm-description"
        open={officialLoginDialogOpen} closeDisabled={busy} onClose={() => setOfficialLogin(null)}>
        <p id="official-channel-confirm-description">
          {officialLogin?.canLogin
            ? officialLogin.status === "apiKey"
              ? "Codex 当前使用 API Key 登录，请先登录 ChatGPT。"
              : "登录 ChatGPT 后即可切换到官方。"
            : "请在 Codex 桌面版登录，返回后会自动切换。"}
        </p>
        {officialLoginRunning && <p role="status">请在浏览器完成 ChatGPT 登录。</p>}
        {dialogError && <p role="alert">{dialogError}</p>}
        <div className="modal-actions">
          {officialLoginRunning ? (
            <button type="button" className="secondary" onClick={() => {
              void api.cancelOfficialLogin().catch(error => setDialogError(errorText(error)));
            }}>取消登录</button>
          ) : (
            <>
              <button type="button" className="secondary" disabled={busy} onClick={() => setOfficialLogin(null)}>取消</button>
              {officialLogin?.canLogin && (
                <button type="button" className="primary" disabled={busy} onClick={loginAndSwitch}>登录 ChatGPT 并切换</button>
              )}
            </>
          )}
        </div>
      </Modal>
      <VersionPicker
        open={versionOpen}
        matching={versionDraft || matching}
        onClose={closeVersion}
        onMatch={acceptVersionMatch}
        onPending={setVersionPending}
        onRetryDetection={retryRuntime}
        retrying={detectingRuntime}
        runtimeMessage={runtimeMessage}
      />
      <Modal id="backup-preview" titleId="backup-dialog-title"
        descriptionId="backup-preview-note" title="历史配置" size="wide" tall
        open={!!selectedBackup} onClose={() => setSelectedBackup(null)}>
        {selectedBackup && (
          <>
            <div className="backup-preview-meta">
              <p id="backup-preview-date" className="field-help">
                {date(selectedBackup.created)}
              </p>
              <p
                id="backup-preview-path"
                className="field-help"
                title={displayPath(selectedBackup.file)}
              >
                {displayPath(selectedBackup.file)}
              </p>
            </div>
            <div className="backup-preview-summary">
              {selectedBackup.baseUrl && <p className="field-help backup-preview-url" title={selectedBackup.baseUrl}>{selectedBackup.baseUrl}</p>}
              {selectedBackup.keepOfficialLogin && <span className="backup-login-badge">保留官方登录</span>}
              <p id="backup-preview-note" className="field-help">密钥已隐藏。</p>
            </div>
            {selectedBackup.existed ? (
              <pre
                id="backup-preview-code"
                tabIndex={0}
                aria-label="历史配置内容"
              >
                {selectedBackup.content || "（空配置文件）"}
              </pre>
            ) : (
              <p className="field-help">
                配置前文件不存在，还原将移除当前配置文件。
              </p>
            )}
            <p id="backup-preview-status" role="alert" title={dialogError || undefined}>
              {dialogError}
            </p>
            <div className="backup-preview-footer">
              <button
                className="text-button danger-button"
                disabled={busy}
                onClick={() =>
                  void run(async () => {
                    const result = await api.deleteBackup(selectedBackup.id);
                    if (!result.canceled) {
                      setSelectedBackup(null);
                      setBackups(await api.backups());
                    }
                  }, true)
                }
              >
                删除备份
              </button>
              <button
                className="primary"
                disabled={busy}
                onClick={() => restoreBackup(selectedBackup.id, true)}
              >
                还原此配置
              </button>
            </div>
          </>
        )}
      </Modal>
    </>
  );
}
