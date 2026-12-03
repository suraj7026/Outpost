import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { environmentApi, nativeApp, recordedPreview, type EnvironmentId } from "./api";
import type { Catalogue } from "./agent/types";
import { Channel } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { ollamaCloudModels } from "./models";
import { controlCommandBlocker } from './control-mode';
import { mergeRecords, overlayLive, type LiveFrame } from "./live";
import { nextReconnectDelay } from "./reconnect-backoff";
import { isServerRecord, type ConnectionInfo, type EventPage, type Json, type ModelCatalogue, type RuntimeInfo, type ServerRecord, type Snapshot } from "./types";

const transportFailure = (message: string) => /Cannot reach your server\.|Private SSH connection is unavailable|error sending request|error decoding response body|operation timed out/.test(message);

const MAX_MALFORMED_RECORD_WARNINGS = 20;
let malformedRecordWarnings = 0;

function warnMalformedRecords(source: string, dropped: number) {
  if (dropped <= 0 || malformedRecordWarnings >= MAX_MALFORMED_RECORD_WARNINGS) return;
  malformedRecordWarnings += 1;
  console.warn(`[Outpost] Dropped ${dropped} malformed server record(s) from ${source}.`);
}

export function sanitizeServerRecords(value: unknown, source: string): ServerRecord[] {
  if (!Array.isArray(value)) {
    if (value !== undefined && value !== null) warnMalformedRecords(source, 1);
    return [];
  }
  const valid: ServerRecord[] = [];
  let dropped = 0;
  for (const item of value) {
    if (isServerRecord(item)) valid.push(item);
    else dropped += 1;
  }
  if (dropped > 0) warnMalformedRecords(source, dropped);
  return valid;
}

export function sanitizeServerRecord(value: unknown, source: string): ServerRecord | null {
  if (isServerRecord(value)) return value;
  warnMalformedRecords(source, 1);
  return null;
}

/** One mounted supervisor per owner. Selection never changes this supervisor's identity. */
export function useConnection(environmentId: EnvironmentId = null, route = "", retired = false) {
  const api = useMemo(() => environmentApi(environmentId), [environmentId]);
  const [records, setRecords] = useState<ServerRecord[]>([]), [liveRecords, setLiveRecords] = useState<ServerRecord[]>([]);
  const [info, setInfo] = useState<ConnectionInfo | null>(null), [runtime, setRuntime] = useState<RuntimeInfo | null>(null);
  const [models, setModels] = useState<string[]>([]), [agentCatalogue, setAgentCatalogue] = useState<Catalogue | null>(null);
  const [connecting, setConnecting] = useState(false);
  const [connected, setConnected] = useState(false), [streaming, setStreaming] = useState(false), [busy, setBusy] = useState(false);
  const [error, setError] = useState(""), [lastSync, setLastSync] = useState<Date | null>(null);
  const generation = useRef(0), cursor = useRef(0), catalogueRevision = useRef(0), infoRevision = useRef(0);
  const alive = useRef(false), paused = useRef(false), executing = useRef(false), syncing = useRef(false), streamActive = useRef(false);
  const connectedRef = useRef(false);
  const reconnectAttempt = useRef(0);
  const reconnectTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingLifecycleWake = useRef(false);
  const connectRef = useRef<(resume?: boolean) => Promise<void>>(async () => {});
  const authority = useRef({ connected, retired, pending: !!info?.pending || !!info?.pendingError });
  authority.current = { connected, retired, pending: !!info?.pending || !!info?.pendingError };
  const lifecycle = useRef(info?.lifecycle); lifecycle.current = info?.lifecycle;
  const current = useCallback((ticket: number) => alive.current && ticket === generation.current, []);
  const clearReconnectTimer = useCallback(() => {
    if (reconnectTimer.current !== null) {
      clearTimeout(reconnectTimer.current);
      reconnectTimer.current = null;
    }
  }, []);
  const scheduleReconnect = useCallback((fast = false) => {
    if (!alive.current || paused.current || syncing.current || streamActive.current || connectedRef.current) return;
    if (reconnectTimer.current !== null) return;
    const delay = fast ? 1000 : nextReconnectDelay(reconnectAttempt.current);
    if (!fast) reconnectAttempt.current += 1;
    reconnectTimer.current = setTimeout(() => {
      reconnectTimer.current = null;
      if (!alive.current || paused.current || syncing.current || streamActive.current || connectedRef.current) return;
      if (executing.current) {
        if (!fast) reconnectAttempt.current = Math.max(0, reconnectAttempt.current - 1);
        reconnectTimer.current = setTimeout(() => {
          reconnectTimer.current = null;
          scheduleReconnect(fast);
        }, 1000);
        return;
      }
      void connectRef.current(false);
    }, delay);
  }, []);
  const refreshInfo = useCallback(async () => {
    const ticket = generation.current, revision = ++infoRevision.current;
    const next = await api.call<ConnectionInfo>("connection_info");
    if (current(ticket) && revision === infoRevision.current) setInfo(next);
    return next;
  }, [api, current]);
  const refreshAgent = useCallback(async (network = false) => {
    const ticket = generation.current, revision = ++catalogueRevision.current;
    try {
      if (retired) throw new Error("Legacy mutations retired. Select the verified environment.");
      const value = await api.agentRequest<Catalogue>({ type: network ? "refresh" : "catalogue" });
      if (value.protocolVersion !== 1) throw new Error("Server provider protocol requires a desktop update.");
      if (current(ticket) && revision === catalogueRevision.current) setAgentCatalogue(value);
      return value;
    } catch {
      if (current(ticket) && revision === catalogueRevision.current) setAgentCatalogue(null);
      throw new Error("Provider catalogue unavailable. Refresh before selecting a model.");
    }
  }, [api, retired, current]);
  const refresh = useCallback(async () => {
    const ticket = generation.current;
    try {
      const snapshot = await api.query<Snapshot>("snapshot");
      if (!current(ticket)) return;
      if (snapshot && typeof snapshot === "object" && typeof snapshot.cursor === "number" && Number.isFinite(snapshot.cursor)) {
        if (snapshot.cursor >= cursor.current) {
          cursor.current = snapshot.cursor;
          setRecords(sanitizeServerRecords(snapshot.records, "snapshot"));
        }
      } else {
        warnMalformedRecords("snapshot", 1);
      }
      connectedRef.current = true;
      reconnectAttempt.current = 0;
      clearReconnectTimer();
      setConnected(true); setLastSync(new Date());
      await refreshInfo();
      if (current(ticket)) {
        try {
          const nextRuntime = await api.query<RuntimeInfo>("runtime");
          if (current(ticket)) setRuntime(nextRuntime);
        } catch {}
      }
    } catch (error) {
      if (current(ticket)) {
        connectedRef.current = false;
        setConnected(false);
        if (!syncing.current && !paused.current && !streamActive.current) scheduleReconnect();
      }
      throw error;
    }
  }, [api, current, refreshInfo, clearReconnectTimer, scheduleReconnect]);
  const disconnect = useCallback(async () => {
    paused.current = true; ++generation.current; ++catalogueRevision.current;
    streamActive.current = false; syncing.current = false; connectedRef.current = false;
    clearReconnectTimer();
    setConnected(false); setConnecting(false); setStreaming(false); setLiveRecords([]);
    await api.disconnect(true);
    await refreshInfo();
  }, [api, refreshInfo, clearReconnectTimer]);
  const connect = useCallback(async (resume = false) => {
    paused.current = false;
    clearReconnectTimer();
    if (resume) reconnectAttempt.current = 0;
    const ticket = ++generation.current;
    let backendConnecting = false;
    pendingLifecycleWake.current = false;
    // A restored installation may rewind its ledger. Keep stale records visible,
    // but establish this lifecycle's cursor from its first authoritative snapshot.
    cursor.current = 0;
    syncing.current = true; streamActive.current = false; connectedRef.current = false; setConnecting(true);
    setConnected(false); setStreaming(false); setLiveRecords([]);
    setModels([]); setRuntime(null); setAgentCatalogue(null); ++catalogueRevision.current;
    try {
      // Await cancellation before starting a successor; obsolete connect attempts never start streams.
      await api.disconnect();
      if (!current(ticket)) return;
      if (resume && environmentId !== null && lifecycle.current) {
        await api.call("connection_policy", { enabled: true });
        if (!current(ticket)) return;
      }
      const nextInfo = await refreshInfo();
      if (!current(ticket)) return;
      if (environmentId === null && !nextInfo.endpoint) {
        paused.current = true;
        setRecords([]); setLastSync(null); setError("");
        return;
      }
      if (nextInfo.lifecycle && nextInfo.lifecycle.state !== "connected") {
        paused.current = nextInfo.lifecycle.state === "paused";
        backendConnecting = nextInfo.lifecycle.state === "connecting";
        setError(
          nextInfo.lifecycle.state === "needs_attention"
            ? nextInfo.lifecycle.error || "Saved server access needs attention."
            : nextInfo.lifecycle.state === "update_required"
              ? nextInfo.lifecycle.error || "Server update required: this server still uses legacy request signing. Push the latest server update to reconnect."
              : "",
        );
        return;
      }
      await refresh();
      if (!current(ticket)) return;
      setError("");
      const runtimeInfo = await api.query<RuntimeInfo>("runtime");
      if (!current(ticket)) return;
      setRuntime(runtimeInfo);
      try {
        if (runtimeInfo.piManagement && !recordedPreview() && !retired) await refreshAgent();
        else {
          const catalogue = await api.query<ModelCatalogue>("models");
          if (current(ticket)) setModels(ollamaCloudModels(catalogue.models));
        }
      } catch (error) { if (current(ticket)) setError(`Server connected, but the model catalogue is unavailable: ${String(error)}`); }
      if (!current(ticket) || !nativeApp() || recordedPreview()) return;
      const channel = new Channel<LiveFrame>();
      channel.onmessage = (frame) => {
        if (!current(ticket)) return;
        if (!frame || typeof frame !== "object") {
          warnMalformedRecords("stream.frame", 1);
          return;
        }
        streamActive.current = true; connectedRef.current = true;
        reconnectAttempt.current = 0; clearReconnectTimer();
        setStreaming(true); setConnected(true); setLastSync(new Date());
        if (frame.type === "snapshot") {
          if (typeof frame.cursor !== "number" || !Number.isFinite(frame.cursor)) {
            warnMalformedRecords("stream.snapshot", 1);
            return;
          }
          if (frame.cursor < cursor.current) return;
          cursor.current = frame.cursor;
          setRecords(sanitizeServerRecords(frame.records, "stream.snapshot.records"));
          setLiveRecords(sanitizeServerRecords(frame.live, "stream.snapshot.live"));
        } else if (frame.type === "records") {
          if (typeof frame.cursor === "number" && Number.isFinite(frame.cursor)) {
            cursor.current = Math.max(cursor.current, frame.cursor);
          }
          const incoming = sanitizeServerRecords(frame.records, "stream.records");
          if (incoming.length > 0) setRecords(previous => mergeRecords(previous, incoming));
        } else if (frame.type === "live") {
          const record = sanitizeServerRecord(frame.record, "stream.live");
          if (record) {
            setLiveRecords(previous => [...previous.filter(row => row.id !== record.id || row.kind !== record.kind), record]);
          }
        } else if (frame.type === "settled") {
          const record = sanitizeServerRecord(frame.record, "stream.settled");
          if (record) {
            setRecords(previous => mergeRecords(previous, [record]));
            setLiveRecords(previous => previous.filter(row => row.id !== record.id || row.kind !== record.kind));
          }
        }
      };
      void api.call("stream_events", { channel }).catch(error => {
        if (current(ticket)) setError(lifecycle.current && transportFailure(String(error)) ? "" : `Live connection interrupted. ${String(error)}`);
      }).finally(() => {
        if (current(ticket)) {
          streamActive.current = false; connectedRef.current = false;
          setStreaming(false); setConnected(false); setLiveRecords([]);
          if (!paused.current && !syncing.current) scheduleReconnect();
        }
      });
    } catch (error) { if (current(ticket)) {
      connectedRef.current = false;
      setConnected(false);
      const message = String(error);
      setError(lifecycle.current && transportFailure(message) ? "" : message);
    } }
    finally {
      if (current(ticket)) {
        syncing.current = false; setConnecting(false);
        if (pendingLifecycleWake.current && !connectedRef.current && !paused.current && !streamActive.current) {
          pendingLifecycleWake.current = false;
          reconnectAttempt.current = 0;
          void connectRef.current(false);
        } else if (!connectedRef.current && !paused.current && !streamActive.current) {
          scheduleReconnect(backendConnecting);
        }
      }
    }
  }, [api, current, refresh, refreshInfo, refreshAgent, environmentId, retired, clearReconnectTimer, scheduleReconnect]);
  connectRef.current = connect;
  useEffect(() => {
    alive.current = true;
    reconnectAttempt.current = 0;
    clearReconnectTimer();
    void connect();
    return () => {
      alive.current = false;
      clearReconnectTimer();
      ++generation.current;
      ++catalogueRevision.current;
      void api.disconnect().catch(() => {});
    };
  }, [connect, api, route, clearReconnectTimer]);
  useEffect(() => {
    if (!nativeApp() || recordedPreview() || environmentId === null) return;
    let active = true;
    let unlisten: (() => void) | undefined;
    void listen<{ environmentId?: string; state?: string }>("outpost://lifecycle", event => {
      if (!active || event.payload?.environmentId !== environmentId) return;
      reconnectAttempt.current = 0;
      if (!alive.current || paused.current || executing.current || streamActive.current || connectedRef.current) return;
      if (syncing.current) {
        pendingLifecycleWake.current = true;
        return;
      }
      clearReconnectTimer();
      void connectRef.current(false);
    }).then(stop => {
      if (active) unlisten = stop;
      else stop();
    }).catch(() => {});
    return () => {
      active = false;
      unlisten?.();
    };
  }, [environmentId, clearReconnectTimer]);
  useEffect(() => {
    const wake = () => {
      reconnectAttempt.current = 0;
      if (!alive.current || paused.current || syncing.current || executing.current || streamActive.current || connectedRef.current) return;
      clearReconnectTimer();
      void connectRef.current(false);
    };
    window.addEventListener("focus", wake);
    window.addEventListener("online", wake);
    return () => {
      window.removeEventListener("focus", wake);
      window.removeEventListener("online", wake);
    };
  }, [clearReconnectTimer]);
  useEffect(() => {
    if (!connected) return;
    const timer = setInterval(async () => {
      if (paused.current || syncing.current || executing.current || streamActive.current) return;
      const ticket = generation.current;
      syncing.current = true;
      let failed = false;
      try {
        let page: EventPage;
        do {
          page = await api.query<EventPage>("events", { after: cursor.current });
          if (!current(ticket) || streamActive.current) return;
          if (!page || typeof page !== "object") {
            warnMalformedRecords("events", 1);
            break;
          }
          if (typeof page.nextCursor === "number" && Number.isFinite(page.nextCursor)) {
            cursor.current = page.nextCursor;
          }
          const payloads = Array.isArray(page.events)
            ? page.events.map(event => (event && typeof event === "object" ? (event as { payload?: unknown }).payload : undefined))
            : [];
          const incoming = sanitizeServerRecords(payloads, "events");
          if (incoming.length > 0) setRecords(previous => mergeRecords(previous, incoming));
        } while (page.hasMore === true);
        setLastSync(new Date());
      } catch (error) {
        if (current(ticket)) {
          failed = true;
          connectedRef.current = false;
          setConnected(false);
          setError(lifecycle.current && transportFailure(String(error)) ? "" : String(error));
        }
      }
      finally {
        if (current(ticket)) {
          syncing.current = false;
          if (failed) scheduleReconnect();
        }
      }
    }, 2000);
    return () => clearInterval(timer);
  }, [connected, api, current, scheduleReconnect]);
  const perform = useCallback(async <T,>(operation: () => Promise<T>, recovery = false): Promise<T | undefined> => {
    if (executing.current || !alive.current || authority.current.retired || (!recovery && (!authority.current.connected || authority.current.pending))) return;
    executing.current = true; setBusy(true); setError("");
    const ticket = generation.current;
    try {
      const result = await operation();
      if (!current(ticket)) return result;
      try {
        if (streamActive.current) {
          if (isServerRecord(result)) setRecords(previous => mergeRecords(previous, [result]));
          else if (Array.isArray(result) && result.length > 0 && result.every(isServerRecord)) {
            setRecords(previous => mergeRecords(previous, result));
          }
          await refreshInfo();
        } else {
          await refresh();
        }
      } catch (error) {
        if (current(ticket)) setError(`Command accepted. History refresh failed; do not submit it again. ${String(error)}`);
      }
      return result;
    } catch (error) {
      if (current(ticket)) {
        setError(String(error));
        await refreshInfo().catch(() => {});
      }
      return undefined;
    } finally {
      // Reconnect may have observed this operation's pending slot. Discard its old
      // history result, but reconcile native recovery state in the current lifecycle.
      // Failed reads retain the last known blocker; never infer clearance from success.
      if (alive.current && ticket !== generation.current) await refreshInfo().catch(() => {});
      executing.current = false;
      if (alive.current) setBusy(false);
    }
  }, [current, refresh, refreshInfo]);
  const combinedRecords = useMemo(() => overlayLive(records, liveRecords), [records, liveRecords]);
  const controlAuthority = useRef({ runtime, records: combinedRecords });
  controlAuthority.current = { runtime, records: combinedRecords };
  const command = useCallback((kind: string, id: string, revision: number, payload: Record<string, Json> = {}) =>
    perform(() => {
      const current = controlAuthority.current;
      const blocked = controlCommandBlocker(current.runtime, current.records, kind, id, payload);
      if (blocked) throw new Error(blocked);
      return api.send(kind, id, revision, payload);
    }), [api, perform]);
  const reconnecting = !!info?.lifecycle && !connected && !["paused", "needs_attention", "update_required"].includes(info.lifecycle.state);
  const updateRequired = !connected && (
    info?.lifecycle?.state === "update_required"
    || Boolean(info?.legacyUpdateOnly)
    || (environmentId !== null && error === "invalid_signature")
  );
  const resume = useCallback(() => connect(true), [connect]);
  return useMemo(() => ({ environmentId, api, retired, records: combinedRecords, streaming, info, runtime, models, agentCatalogue,
    refreshAgent, connected, connecting, reconnecting, updateRequired, busy, error, lastSync, connect: resume, disconnect, refresh, perform, command, setError }),
  [environmentId, api, retired, combinedRecords, streaming, info, runtime, models, agentCatalogue, refreshAgent, connected, connecting, reconnecting, updateRequired, busy, error, lastSync, resume, disconnect, refresh, perform, command]);
}
export type Connection = ReturnType<typeof useConnection>;
