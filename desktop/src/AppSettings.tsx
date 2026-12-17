import { Modal } from "./Modal";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { CheckIcon, ChevronRightIcon, CopyIcon, GearIcon } from "./icons";
import { api, type DiagnosticReport } from "./api";

export function AppSettings({ baseUrl, theme, isWindows, updateAvailable, updateRow, updatePrompt, extraRows, historyBusy, onOpenHistory }: {
  baseUrl: string;
  theme: ReactNode;
  isWindows: boolean;
  updateAvailable: boolean;
  updateRow: ReactNode;
  updatePrompt: ReactNode;
  extraRows?: (close: () => void) => ReactNode;
  historyBusy: boolean;
  onOpenHistory?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [section, setSection] = useState<"settings" | "diagnostics">("settings");
  const [confirmRepair, setConfirmRepair] = useState(false);
  const [repairing, setRepairing] = useState(false);
  const [repairSummary, setRepairSummary] = useState("");
  const [busy, setBusy] = useState(false);
  const [report, setReport] = useState<DiagnosticReport | null>(null);
  const [message, setMessage] = useState("");
  const [copied, setCopied] = useState(false);
  const logRef = useRef<HTMLPreElement>(null);
  useEffect(() => { if (logRef.current) logRef.current.scrollTop = 0; }, [report, busy]);
  const copyTimer = useRef<ReturnType<typeof setTimeout>>();
  useEffect(() => () => clearTimeout(copyTimer.current), []);
  const resetCopied = () => {
    clearTimeout(copyTimer.current);
    setCopied(false);
  };
  const request = useRef(0);
  const openDiagnostics = () => {
    request.current++;
    setConfirmRepair(false);
    setRepairSummary("");
    setReport(null);
    setMessage("");
    resetCopied();
    setBusy(false);
    setSection("diagnostics");
  };
  const run = async (summary = "") => {
    setRepairSummary(summary);
    const current = ++request.current;
    setBusy(true);
    setReport(null);
    setMessage("");
    resetCopied();
    try {
      const result = await api.windowsDiagnostics(baseUrl);
      if (current === request.current) setReport(result);
    }
    catch (error) { if (current === request.current) setMessage(typeof error === "string" ? error : "排查未完成，请重试。"); }
    finally { if (current === request.current) setBusy(false); }
  };
  const addingProxy = report?.repairTargets[0]?.source === "addDotEnv";
  const repair = async () => {
    if (!report?.repairId || repairing) return;
    setRepairing(true);
    resetCopied();
    setMessage("");
    let summary: string;
    try {
      const { commented, removed, failed, added } = await api.repairWindowsProxy(report.repairId);
      const skipped = report.repairTargets.length - commented - removed.length - failed - Number(!!added);
      summary = [
        added && "已在 Codex .env 中设置 HTTPS_PROXY",
        commented > 0 && `已注释 .env 中的 ${commented} 行代理配置`,
        removed.length > 0 && `已清除 ${removed.length} 个用户变量`,
        skipped > 0 && `${skipped} 项已变化或无法确认失效，已跳过`,
        failed > 0 && `${failed} 项未能修复，请检查写入权限`,
      ].filter(Boolean).join("，") + "。";
      if (added || commented || removed.length) summary += "请完全退出并重新打开 Codex。";
    } catch (error) {
      summary = typeof error === "string" ? error : "未能确认修复结果。";
    } finally {
      setConfirmRepair(false);
      setRepairing(false);
    }
    await run(summary);
  };
  const text = report ? [
    ...report.checks.map(row => `[${{ ok: "OK", warning: "WARN", info: "INFO" }[row.status] || row.status}] ${row.name} | ${row.detail}`),
    ...(report.configurations || []).map(config => `\n[CONFIG] ${config.source}\n${config.content}`),
  ].join("\n") : "";
  return <>
    <button type="button" className="settings-entry" aria-label="设置" title={updateAvailable ? "设置 · 有新版本" : "设置"} onClick={() => { setSection("settings"); setOpen(true); }}>
      <GearIcon />
      {updateAvailable && <span className="software-update-dot" role="img" aria-label="有新版本" />}
    </button>
    <Modal open={open} onClose={() => confirmRepair ? setConfirmRepair(false) : setOpen(false)} closeLabel="关闭" closeDisabled={repairing}
      title={section === "settings" ? "设置" : confirmRepair ? (addingProxy ? "为 Codex 启用本机代理" : "修复失效代理") : "问题排查"}
      size={section === "diagnostics" ? "wide" : "default"}>
      <div hidden={section !== "settings"}>
        <div className="settings-list">
          <div className="settings-theme-row"><span>外观主题</span>{theme}</div>
          {onOpenHistory && <button id="open-history" type="button" className="settings-diagnostic-row" disabled={historyBusy} onClick={() => { setOpen(false); onOpenHistory(); }}>
            <span>历史备份</span><ChevronRightIcon />
          </button>}
          {isWindows && <button type="button" className="settings-diagnostic-row" onClick={openDiagnostics}>
            <span>问题排查</span><ChevronRightIcon />
          </button>}
          {extraRows?.(() => setOpen(false))}
          {updateRow}
        </div>
      </div>
      {confirmRepair && report && <>
        <p className="diagnostic-intro">{addingProxy ? "直连失败，通过以下本机 HTTP 代理可以访问接口。确认后将重新检测，仅在 Codex 的 .env 不存在时创建。" : "以下本地代理无法连接。确认后会重新检测，只处理仍不可达且配置未变的项目。"}</p>
        <ul className="diagnostic-targets">
          {report.repairTargets.map(item => <li key={`${item.source}-${item.line}-${item.name}`}>
            <span>{item.source === "addDotEnv" ? "新建 Codex .env" : item.source === "dotEnv" ? `注释 .env 第 ${item.line} 行` : "清除用户变量"}</span>
            <code>{item.name}={item.value}</code>
          </li>)}
        </ul>
        <p className="diagnostic-intro">{addingProxy ? "请确认这是你信任的代理。Codex 及其子进程的 HTTPS 请求可能经过它。请保持代理运行，停用时可从 .env 移除此项。" : <>{report.repairTargets.some(item => item.source === "user") && "清除用户变量会影响当前账户下的其他应用。"}如果只是暂时关闭了代理，请取消并启动代理软件。</>}</p>
        <div className="modal-actions">
          <button type="button" className="secondary" disabled={repairing} onClick={() => setConfirmRepair(false)}>取消</button>
          <button type="button" className="primary" disabled={repairing} onClick={() => void repair()}>{repairing ? "正在修复…" : "确认修复"}</button>
        </div>
      </>}
      {section === "diagnostics" && !confirmRepair && <>
      <p className="diagnostic-intro">遇到对话一直重连、无法对话或回复慢？排查后可复制报告，发给客服协助处理。</p>
      <pre ref={logRef} className="diagnostic-log" aria-label="排查日志" tabIndex={0}>{text || (busy ? "[RUN] 正在排查…" : message ? "[ERROR] 排查未完成" : "等待排查")}</pre>
      <p className="diagnostic-feedback" role="status" aria-live="polite">{repairSummary}{message}</p>
      <div className="diagnostic-actions">
        <button type="button" className="primary" disabled={busy} onClick={() => void run()}>{busy ? "正在排查…" : report ? "再次排查" : "开始排查"}</button>
        {report?.repairId && report.repairTargets.length > 0 && <button type="button" className="secondary" onClick={() => setConfirmRepair(true)}>尝试修复</button>}
        {report && <button type="button" className="secondary diagnostic-copy" title={copied ? "已复制" : "复制报告"} onClick={async () => {
          try {
            await navigator.clipboard.writeText(text);
            setMessage("");
            clearTimeout(copyTimer.current);
            setCopied(true);
            copyTimer.current = setTimeout(() => setCopied(false), 2000);
          }
          catch { resetCopied(); setMessage("复制失败，请重试。"); }
        }}>{copied ? <CheckIcon /> : <CopyIcon />}复制报告</button>}
      </div>
      </>}
    </Modal>
    {(!open || section === "settings") && updatePrompt}
  </>;
}
