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

type Latencies = Record<string, number | null>;

function rankedOrigins(latencies: Latencies) {
  const [preferred, ...alternatives] = apiOrigins;
  alternatives.sort((a, b) => (latencies[a] ?? Infinity) - (latencies[b] ?? Infinity));
  return latencies[preferred] == null ? [...alternatives, preferred] : [preferred, ...alternatives];
}

export function ApiAddressPicker({ id, codex = false, clearId, ...props }: Omit<EditablePickerProps, "options"> & {
  id: string;
  codex?: boolean;
  clearId?: string;
}) {
  const [latencies, setLatencies] = useState<Latencies>();
  const [selecting, setSelecting] = useState(false);
  const [unreachable, setUnreachable] = useState(false);
  const pending = useRef<Promise<Latencies> | null>(null);
  const current = useRef(props);
  current.current = props;
  const suffix = codex ? "/v1" : "";
  const measure = useCallback(() => {
    if (pending.current) return pending.current;
    setLatencies(undefined);
    setUnreachable(false);
    pending.current = invoke<Latencies>("measure_api_addresses")
      .catch(() => ({} as Latencies))
      .then(result => {
        setLatencies(result);
        return result;
      })
      .finally(() => { pending.current = null; });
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
    if (results[origin] == null) {
      setUnreachable(true);
    } else if (!current.current.disabled && current.current.value === initialValue && initialValue !== address) {
      current.current.onChange(address);
    }
  };
  const options = (latencies ? rankedOrigins(latencies) : apiOrigins).map(origin => origin + suffix);
  return <div className="api-address-row">
    <EditablePicker {...props} id={id} label="API 地址" toggleLabel="选择 API 地址" type="url" clearId={clearId} filterOptions
      options={options} onOpen={measureOnOpen} optionDetail={address => {
        const latency = latencies?.[new URL(address).origin];
        return !latencies ? "测速中…" : latency == null ? "不可达" : `${latency} ms`;
      }} />
    <button type="button" className="secondary api-address-speed" aria-controls={id}
      disabled={props.disabled || selecting} aria-busy={selecting} onClick={() => void chooseAvailable()}>
      {selecting ? "测速中…" : unreachable ? "均不可达" : "一键选择"}
    </button>
  </div>;
}
