import { invoke as tauriInvoke } from "@tauri-apps/api/core";
export type Tool = "codex" | "claude";
export type Mapping = { opus?: string; sonnet?: string; haiku?: string };
export type Speed = "standard" | "fast";
export type Inspection = {
  hasOfficialCredentials?: boolean;
  mapping?: Mapping;
  file: string;
  revision: string;
  testMode: boolean;
  baseUrl: string | null;
  model: string | null;
  serviceTier?: string | null;
  hasKey: boolean;
  apiKey: string;
  modelChannel: "api" | "official";
  keepOfficialLogin: boolean;
  supportsWebsockets?: boolean;
  platform: string;
};
export type Backup = {
  id: string;
  file: string;
  created: string;
  kind: string;
  existed: boolean;
  baseUrl: string | null;
  keepOfficialLogin: boolean;
};
export type BackupPreview = Backup & {
  baseUrl: string | null;
  model: string | null;
  content: string | null;
};
export type Selection =
  | { mode: "auto" }
  | { mode: "installed"; id: string }
  | {
      mode: "manual";
      kind: "cli" | "desktop";
      runtimeVersion: string;
      appVersion?: string;
    };
export type Matching = {
  installations: {
    id: string;
    kind: string;
    runtimeVersion: string | null;
    appVersion?: string;
  }[];
  selection: Selection;
  template: { id: string; version: string; digest: string } | null;
  latestTemplate: { id: string; version: string; digest: string } | null;
  templateUpdateAvailable: boolean;
  offline: boolean;
  needsSelection: boolean;
  modelClientVersion: string | null;
};
export type Outcome = { canceled?: boolean; warning?: string };
export type OfficialLoginStatus = { status: "chatgpt" | "apiKey" | "missing"; canLogin: boolean };
export type RepairKind = "proxy" | "cliPath";
export type DiagnosticReport = {
  schemaVersion: number;
  hasDotEnvProxy: boolean;
  repairId: string | null;
  repairTargets: { source: "dotEnv" | "user" | "addDotEnv"; name: string; value: string; line: number }[];
  configurations: { source: string; content: string }[];
  checks: { name: string; status: "ok" | "warning" | "info"; detail: string }[];
};
export type Connection = { apiKey: string; baseUrl: string; model: string };
export type ClaudeDesktopStatus = { profilePath: string; configured: boolean; models?: string[]; baseUrl?: string | null; model?: string | null; hasKey?: boolean; canRefresh?: boolean; keyStoreError?: string | null; modelDiscovery?: boolean; context1m?: boolean; allowAllWebsites?: boolean };
export type ClaudeDesktopOptions = { modelDiscovery: boolean; context1m: boolean; allowAllWebsites: boolean; models: string[] };
export function installationLabel(v: { kind: string; runtimeVersion: string | null; appVersion?: string }) {
  if (v.kind === "claude") return `Claude Code · ${v.runtimeVersion || "未知"}`;
  if (v.kind === "cli") return `Codex CLI · ${v.runtimeVersion || "未知"}`;
  return `桌面版${v.appVersion ? ` ${v.appVersion}` : ""} · 内核 ${v.runtimeVersion || "未知"}`;
}
export type QuotaRow = { label: string; value: string; remaining?: number | null; resetAt?: number | null; resetPending?: boolean };
export type Quota = { channel: "api" | "official"; planType?: string | null; rows: QuotaRow[]; groups?: { id: number; title: string; expiresAt?: number; rows: QuotaRow[] }[] };
export function toolApi(tool: Tool) {
 const invoke = <T,>(command: string, args: Record<string, unknown> = {}) => tauriInvoke<T>(command, { ...args, tool });
 return {
  openWallet: () => invoke<void>("open_wallet"),
  quota: (channel: "api" | "official") => invoke<Quota>("quota", { channel }),
  repairWindowsDiagnostic: (repairId: string, kind: RepairKind) => invoke<{ commented: number; removed: string[]; failed: number; added?: boolean }>("repair_windows_diagnostic", { repairId, kind }),
  windowsDiagnostics: (baseUrl: string) => invoke<DiagnosticReport>("windows_diagnostics", { baseUrl }),
  check: (selection: Selection | null = null, force = false) =>
    invoke<Matching>("check", { selection, force }),
  updateTemplate: () => invoke<Matching>("update_template"),
  models: (apiKey: string, baseUrl: string) =>
    invoke<string[]>("models", { apiKey, baseUrl }),
  inspect: () => invoke<Inspection>("inspect"),
  hasOfficialLogin: () => invoke<boolean>("has_official_login"),
  officialLoginStatus: () => invoke<OfficialLoginStatus>("official_login_status"),
  loginOfficial: () => invoke<boolean>("login_official"),
  cancelOfficialLogin: () => invoke<void>("cancel_official_login"),
  choose: () => invoke<Inspection>("choose"),
  openConfigFile: () => invoke<void>("open_config_file"),
  preview: (baseUrl: string, model: string, keepOfficialLogin: boolean, modelChannel: "api" | "official" | undefined, mapping?: Mapping, speed?: Speed) =>
    invoke<string>("preview", { baseUrl, model, keepOfficialLogin, modelChannel, mapping, ...(tool === "codex" ? { speed } : {}) }),
  configure: (connection: Connection, keepOfficialLogin: boolean, mapping?: Mapping, modelChannel?: "api" | "official", speed?: Speed) =>
    invoke<Outcome>("configure", { connection, keepOfficialLogin, mapping, modelChannel, ...(tool === "codex" ? { speed } : {}) }),
  switchChannel: (channel: "api" | "official") =>
    invoke<Outcome>("switch_channel", { channel }),
  switchLoginPreference: (enabled: boolean) => invoke<Outcome>("switch_login_preference", { enabled }),
  switchSpeed: (speed: Speed) => invoke<Outcome>("switch_speed", { speed }),
  updateConnection: (update: { file: string; revision: string; baseUrl: string; apiKey: string }) => invoke<Inspection>("update_connection", { update }),
  switchTransport: (supportsWebsockets: boolean) =>
    invoke<Outcome>("switch_transport", { supportsWebsockets }),
  incoming: (keepOfficialLogin: boolean) =>
    invoke<null | Outcome>("incoming", { keepOfficialLogin }),
  backups: () => invoke<Backup[]>("backups"),
  backupPreview: (id: string) =>
    invoke<BackupPreview>("backup_preview", { id }),
  restore: (id: string) => invoke<Outcome>("restore", { id }),
  deleteBackup: (id: string) =>
    invoke<{ canceled?: boolean }>("delete_backup", { id }),
  openClaudeInstaller: () => invoke<void>("open_claude_installer"),
  openClaudeDesktopInstaller: () => invoke<void>("open_claude_desktop_installer"),
  openClaudeDesktopOfflineInstaller: () => invoke<void>("open_claude_desktop_offline_installer"),
  repairClaudeDesktopRuntime: () => invoke<{ repaired: boolean; version: string; targets: string[] }>("repair_claude_desktop_runtime"),
  claudeDesktopInstallation: () => invoke<{ installed: boolean; platform: string; runtimeMissing: boolean; localRuntimeBuild?: string | null; runtimePending?: boolean }>("claude_desktop_installation"),
  claudeDesktopModels: (apiKey: string, baseUrl: string) =>
    invoke<string[]>("claude_desktop_models", { apiKey, baseUrl }),
  claudeDesktopStatus: () => invoke<ClaudeDesktopStatus>("claude_desktop_status"),
  incomingClaudeDesktop: () => invoke<ClaudeDesktopStatus | null>("incoming_claude_desktop"),
  configureClaudeDesktop: (connection: Connection, options: ClaudeDesktopOptions) =>
    invoke<ClaudeDesktopStatus>("configure_claude_desktop", { connection, options }),
  openChatgptInstaller: (directDownload = false) => invoke<void>("open_chatgpt_installer", { directDownload }),
  restartChatgpt: () => invoke<void>("restart_chatgpt"),
};

}
export const api = toolApi("codex");
export const incomingTool = () => tauriInvoke<Tool | "claude-desktop" | null>("incoming_tool");
