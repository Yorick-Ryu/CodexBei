// @refresh reset
import { createContext, useCallback, useContext, useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { getVersion } from "@tauri-apps/api/app";
import { invoke } from "@tauri-apps/api/core";
import { check, Update } from "@tauri-apps/plugin-updater";
import { relaunch } from "@tauri-apps/plugin-process";
import { Modal } from "./Modal";
import { ArrowRightIcon } from "./icons";

type Phase = "idle" | "checking" | "downloading" | "ready" | "installing" | "installed" | "restarting" | "error";

async function checkGitHubUpdate(expectedVersion?: string) {
  const metadata = await invoke<ConstructorParameters<typeof Update>[0] | null>(
    "check_github_update", { expectedVersion },
  );
  return metadata ? new Update(metadata) : null;
}

type Metadata = ConstructorParameters<typeof Update>[0];

async function findUpdate() {
  try {
    const metadata = await invoke<Metadata | null>("check_mirror_update");
    return { candidate: metadata ? new Update(metadata) : null, github: false };
  } catch {
    try { return { candidate: await check({ timeout: 15000 }), github: false }; }
    catch { return { candidate: await checkGitHubUpdate(), github: true }; }
  }
}

// Return ownership of the verified package, closing every unused source.
async function downloadUpdate(candidate: Update, github: boolean, progress: (value?: number) => void) {
  const download = async (source: Update) => {
    let received = 0;
    let total = 0;
    progress(undefined);
    await source.download(event => {
      if (event.event === "Started") total = event.data.contentLength || 0;
      if (event.event === "Progress") received += event.data.chunkLength;
      if (total) progress(Math.min(100, Math.round(received / total * 100)));
    }, { timeout: 120000 });
    return source;
  };
  const mirror = await invoke<Metadata | null>("mirror_release_update", { rid: candidate.rid }).catch(() => null);
  if (mirror) {
    const direct = new Update(mirror);
    try {
      await download(direct);
      await candidate.close().catch(() => {});
      return direct;
    } catch { await direct.close().catch(() => {}); }
  }
  try { return await download(candidate); }
  catch (failure) {
    await candidate.close().catch(() => {});
    if (github) throw failure;
    const fallback = await checkGitHubUpdate(candidate.version);
    if (!fallback) throw failure;
    try { return await download(fallback); }
    catch (error) { await fallback.close().catch(() => {}); throw error; }
  }
}

function useUpdateSession() {
  const [version, setVersion] = useState("");
  const [phase, setPhase] = useState<Phase>("idle");
  const [message, setMessage] = useState("");
  const [nextVersion, setNextVersion] = useState("");
  const [progress, setProgress] = useState<number>();
  const [promptOpen, setPromptOpen] = useState(false);
  const [manualCheck, setManualCheck] = useState(false);
  const [checkLabel, setCheckLabel] = useState(false);
  const verified = useRef<Update | null>(null);
  const preparing = useRef<Promise<void> | null>(null);
  const installing = useRef(false);
  const installed = useRef(false);
  const mounted = useRef(true);

  const prepare = useCallback(async () => {
    setPhase("checking");
    setMessage("");
    try {
      const { candidate, github } = await findUpdate().catch(() => ({ candidate: null, github: false }));
      if (!mounted.current) { await candidate?.close(); return; }
      setNextVersion(candidate?.version || "");
      if (!candidate) { setPhase("idle"); return; }
      setPhase("downloading");
      const downloaded = await downloadUpdate(candidate, github, value => {
        if (mounted.current) setProgress(value);
      });
      if (!mounted.current) { await downloaded.close(); return; }
      verified.current = downloaded;
      setPhase("ready");
      setPromptOpen(true);
    } catch {
      if (!mounted.current) return;
      setPhase("error");
      setMessage("下载或校验失败，点击重试");
    }
  }, []);

  const checkNow = useCallback(() => {
    if (verified.current || installed.current) return;
    return preparing.current ??= prepare().finally(() => { preparing.current = null; });
  }, [prepare]);

  useEffect(() => {
    mounted.current = true;
    void getVersion().then(setVersion).catch(() => {});
    const timer = setTimeout(checkNow, 5000);
    const interval = setInterval(checkNow, 4 * 60 * 60 * 1000);
    return () => {
      mounted.current = false;
      clearTimeout(timer); clearInterval(interval);
      void verified.current?.close().catch(() => {});
    };
  }, [checkNow]);

  const checkManually = async () => {
    setManualCheck(true);
    const timer = setTimeout(() => setCheckLabel(true), 200);
    try { await checkNow(); }
    finally { clearTimeout(timer); setManualCheck(false); setCheckLabel(false); }
  };

  const install = async () => {
    const candidate = verified.current;
    if (installing.current || (!candidate && !installed.current)) return;
    installing.current = true;
    setPromptOpen(false);
    setMessage("");
    try {
      if (candidate) {
        setPhase("installing");
        await candidate.install();
        installed.current = true;
        verified.current = null;
        await candidate.close().catch(() => {});
      }
      setPhase("restarting");
      await relaunch();
    } catch {
      setPhase(installed.current ? "installed" : "ready");
      setMessage(installed.current ? "重启失败，点击重试" : "安装失败，点击重试");
      setPromptOpen(true);
    } finally { installing.current = false; }
  };

  return { version, nextVersion, phase, progress, message, manualCheck, checkLabel, checkManually, promptOpen, setPromptOpen, install };
}

const UpdateContext = createContext<ReturnType<typeof useUpdateSession> | null>(null);

export function SoftwareUpdateProvider({ children }: { children: ReactNode }) {
  const session = useUpdateSession();
  return <UpdateContext.Provider value={session}>{children}</UpdateContext.Provider>;
}

export function useSoftwareUpdate({ busy, run }: {
  busy: boolean;
  run: (action: () => Promise<void>, inDialog?: boolean, clearStatus?: boolean) => Promise<void>;
}) {
  const { version, nextVersion, phase, progress, message, manualCheck, checkLabel, checkManually, promptOpen, setPromptOpen, install } = useContext(UpdateContext)!;
  const confirm = () => { if (!busy) void run(install, false, false); };
  const act = () => {
    if (busy) return;
    if (phase === "installed" || phase === "ready") setPromptOpen(true);
    else void checkManually();
  };
  const working = (phase === "checking" && manualCheck) || ["downloading", "installing", "restarting"].includes(phase);
  const status = message || ({ idle: "", checking: checkLabel ? "检查中" : "", downloading: "下载中", ready: "待安装", installing: "安装中", installed: "立即重启", restarting: "重启中", error: "重试" }[phase]);
  const available = !!nextVersion;
  const prompt = promptOpen && !busy && <Modal open title="更新已就绪" onClose={() => setPromptOpen(false)}>
    {message ? <p role="alert">{phase === "installed" ? "更新已安装，应用重启失败。" : "安装失败，可以使用已下载的更新包重试。"}</p>
      : <p>CodexBei v{nextVersion} 已下载并通过校验。现在安装并重启应用吗？</p>}
    <div className="modal-actions">
      <button type="button" className="secondary" onClick={() => setPromptOpen(false)}>稍后</button>
      <button type="button" className="primary" onClick={confirm}>{phase === "installed" ? "重新启动" : message ? "重试安装" : "立即更新"}</button>
    </div>
  </Modal>;
  const row = <button type="button" className="settings-diagnostic-row settings-update-row" aria-label="检查更新" disabled={busy || working} onClick={act} title={nextVersion ? `新版本 ${nextVersion}` : "检查更新"}>
    <span>检查更新</span>
    <span className="settings-row-tail">
      {working && phase !== "checking" && <span className={`update-ring${phase === "downloading" && progress !== undefined ? " update-ring--determinate" : ""}`} role="progressbar" aria-label="更新进度" aria-valuemin={0} aria-valuemax={100} aria-valuenow={phase === "downloading" ? progress : undefined} style={{ "--progress": `${progress || 0}%` } as CSSProperties} />}
      {status && <small className="settings-update-status" role="status" aria-live="polite">{available && <span className="software-update-dot" role="img" aria-label="有新版本" />}<span>{status}{phase === "downloading" && <span className="update-percentage">{progress === undefined ? "\u00a0" : `${progress}%`}</span>}</span></small>}
      <small className="settings-update-versions" aria-label={nextVersion ? `当前版本 ${version || "未知"}，新版本 ${nextVersion}` : `当前版本 ${version || "未知"}`}>
        <span title="当前版本">{version ? `v${version}` : "版本未知"}</span>
        {nextVersion && <><ArrowRightIcon /><span title="新版本">v{nextVersion}</span></>}
      </small>
    </span>
  </button>;
  return { available, row, prompt };
}
