import { invoke } from "@tauri-apps/api/core";
import { useCallback, useRef, useState } from "react";
import { EditablePicker, type EditablePickerProps } from "./EditablePicker";

export const apiOrigins = [
  "https://api.beiapi.top",
  "https://api-cf.beiapi.top",
  "https://api.novapi.cn",
  "https://api.dianapi.cn",
];
const codexAddresses = apiOrigins.map(origin => `${origin}/v1`);
export const defaultCodexAddress = codexAddresses[0];
export const defaultClaudeAddress = apiOrigins[0];
const mainGatewayToleranceMs = 500;

type Failure = "timeout" | "connection" | "invalidResponse" | { http: number };
type Measurement = { medianMs: number | null; successes: number; failures: Failure[] };
// A missing entry is still being measured. A null entry means the command failed.
type Measurements = Partial<Record<string, Measurement | null>>;

function rankedOrigins(results: Measurements) {
  const ranked = [...apiOrigins].sort((a, b) =>
    (results[b]?.successes ?? -1) - (results[a]?.successes ?? -1) ||
    (results[a]?.medianMs ?? 0) - (results[b]?.medianMs ?? 0));
  const preferred = results[apiOrigins[0]];
  const fastest = results[ranked[0]];
  // Compare once against the fastest equally reliable gateway. Pairwise tolerances
  // inside the sort comparator would make the ordering depend on input order.
  if (preferred?.medianMs != null && fastest?.medianMs != null &&
      preferred.successes === fastest.successes &&
      preferred.medianMs - fastest.medianMs <= mainGatewayToleranceMs) {
    return [apiOrigins[0], ...ranked.filter(origin => origin !== apiOrigins[0])];
  }
  return ranked;
}

function failureLabel(failure: Failure) {
  if (typeof failure === "object") return `HTTP ${failure.http}`;
  return { timeout: "超时", connection: "连接失败", invalidResponse: "响应异常" }[failure];
}

function describe(result: Measurement | null | undefined) {
  if (result === undefined) return { text: "测速中…" };
  if (result === null) return { text: "测速失败", title: "未能完成测速，请重试" };
  const { medianMs, successes, failures } = result;
  const latency = medianMs === null ? "不可达" : `${medianMs} ms`;
  const rate = `${successes}/${successes + failures.length} 成功`;
  const reasons = failures.map(failureLabel);
  return {
    text: [latency, rate, reasons[reasons.length - 1]].filter(Boolean).join(" · "),
    title: [rate, medianMs !== null && `延迟中位数 ${latency}`, reasons.length > 0 && `失败原因依次为${reasons.join("、")}`].filter(Boolean).join("，"),
  };
}

export function ApiAddressPicker({ id, codex = false, clearId, ...props }: Omit<EditablePickerProps, "options"> & {
  id: string;
  codex?: boolean;
  clearId?: string;
}) {
  const [results, setResults] = useState<Measurements>({});
  const [selecting, setSelecting] = useState(false);
  const [error, setError] = useState("");
  const pending = useRef<Promise<Measurements> | null>(null);
  const current = useRef(props);
  current.current = props;
  const suffix = codex ? "/v1" : "";
  const measure = useCallback(() => {
    if (pending.current) return pending.current;
    setResults({});
    setError("");
    pending.current = Promise.all(apiOrigins.map(async origin => {
      const result = await invoke<Measurement>("measure_api_address", { origin }).catch(() => null);
      setResults(previous => ({ ...previous, [origin]: result }));
      return [origin, result] as const;
    })).then(entries => Object.fromEntries(entries)).finally(() => { pending.current = null; });
    return pending.current;
  }, []);
  const measureOnOpen = useCallback(() => { void measure(); }, [measure]);
  const chooseAvailable = async () => {
    const initialValue = props.value;
    setSelecting(true);
    const results = await measure();
    setSelecting(false);
    const origin = rankedOrigins(results)[0];
    const address = origin + suffix;
    if (results[origin]?.medianMs == null) {
      setError(apiOrigins.every(key => results[key]?.successes === 0) ? "均不可达" : "测速失败");
    } else if (!current.current.disabled && current.current.value === initialValue && initialValue !== address) {
      current.current.onChange(address);
    }
  };
  const complete = apiOrigins.every(origin => results[origin] !== undefined);
  const options = (complete ? rankedOrigins(results) : apiOrigins).map(origin => origin + suffix);
  return <div className="api-address-row">
    <EditablePicker {...props} id={id} label="API 地址" toggleLabel="选择 API 地址" type="url" clearId={clearId} filterOptions
      options={options} onOpen={measureOnOpen} optionDetail={address => describe(results[new URL(address).origin])} />
    <button type="button" className="secondary api-address-speed" aria-controls={id}
      title={`每条线路测 3 次，优先选择成功次数最多的线路。成功次数相同时，主站比最快线路慢 ${mainGatewayToleranceMs} 毫秒以内，优先选主站。`}
      disabled={props.disabled || selecting} aria-busy={selecting} onClick={() => void chooseAvailable()}>
      {selecting ? "测速中…" : error || "一键选择"}
    </button>
  </div>;
}
