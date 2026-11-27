import type { EnvironmentId } from "./api";
import { readStartupPage } from "./appearance";

export type WorkingPage = "home" | "outputs" | "automations" | "memory" | "machines" | "connection" | "history";
export type WorkingLocation = { page: WorkingPage; hash?: string } | { page: "task"; environmentId: EnvironmentId; taskId: string };
const storageKey = "outpost.last-location.v1";
const crashGuardKey = "outpost.startup-crash-guard.v1";
const CRASH_WINDOW_MS = 10_000;
const MAX_CRASHES_BEFORE_SAFE_HOME = 2;
const pages: WorkingPage[] = ["home", "outputs", "automations", "memory", "machines", "connection", "history"];
const settingsHash = /^#settings(?:\/(?:appearance|servers(?:\/[a-zA-Z0-9_-]+(?:\/(?:general|setup|models|runtime|devices|recovery))?)?))?$/;

interface CrashGuardState {
  target?: string;
  crashes?: number[];
  pending?: { target: string; startedAt: number };
  lastRestored?: { target: string; startedAt: number };
}

function readCrashGuard(): CrashGuardState {
  try {
    const parsed = JSON.parse(sessionStorage.getItem(crashGuardKey) || "null");
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as CrashGuardState) : {};
  } catch {
    return {};
  }
}

function writeCrashGuard(state: CrashGuardState) {
  try {
    sessionStorage.setItem(crashGuardKey, JSON.stringify(state));
  } catch { /* Navigation remains usable when session storage is blocked. */ }
}

function recentTimestamps(timestamps: unknown, now: number): number[] {
  if (!Array.isArray(timestamps)) return [];
  return timestamps.filter((ts): ts is number => typeof ts === "number" && Number.isFinite(ts) && now - ts >= 0 && now - ts <= CRASH_WINDOW_MS);
}

export function markStartupHealthy() {
  const guard = readCrashGuard();
  if (!guard.pending) return;
  const { pending: _cleared, ...rest } = guard;
  writeCrashGuard(rest);
}

export function recordStartupCrash(now = Date.now()) {
  const guard = readCrashGuard();
  const active = guard.pending ?? guard.lastRestored;
  if (!active || typeof active.target !== "string" || typeof active.startedAt !== "number") return;
  if (now - active.startedAt < 0 || now - active.startedAt > CRASH_WINDOW_MS) return;
  const existing = guard.target === active.target ? recentTimestamps(guard.crashes, now) : [];
  const nextCrashes = [...existing, now];
  writeCrashGuard({
    target: active.target,
    crashes: nextCrashes,
    lastRestored: active,
  });
}

export function clearStartupLocation() {
  try { localStorage.removeItem(storageKey); } catch { /* ignore */ }
  try { sessionStorage.removeItem(crashGuardKey); } catch { /* ignore */ }
}

function guardRestoredLocation(location: WorkingLocation, now: number): WorkingLocation {
  if (location.page === "home") return location;
  const key = JSON.stringify(location);
  const guard = readCrashGuard();
  const crashes = guard.target === key ? recentTimestamps(guard.crashes, now) : [];
  if (
    guard.pending &&
    guard.pending.target === key &&
    typeof guard.pending.startedAt === "number" &&
    now - guard.pending.startedAt >= 0 &&
    now - guard.pending.startedAt <= CRASH_WINDOW_MS
  ) {
    crashes.push(guard.pending.startedAt);
  }
  if (crashes.length >= MAX_CRASHES_BEFORE_SAFE_HOME) {
    writeCrashGuard({ target: key, crashes });
    return { page: "home" };
  }
  const attempt = { target: key, startedAt: now };
  writeCrashGuard({ target: key, crashes, pending: attempt, lastRestored: attempt });
  return location;
}

export function readStartupLocation(now = Date.now()): WorkingLocation {
  // Explicit settings links take precedence over a saved launch preference.
  if (window.location.hash || readStartupPage() !== "last") return { page: "home" };
  try {
    const value = JSON.parse(localStorage.getItem(storageKey) || "null");
    if (!value || typeof value !== "object") return { page: "home" };
    if (value.page === "task" && (value.environmentId === null || typeof value.environmentId === "string" && value.environmentId.length > 0) &&
      typeof value.taskId === "string" && value.taskId.length > 0 && value.taskId.length <= 512) {
      return guardRestoredLocation({ page: "task", environmentId: value.environmentId, taskId: value.taskId }, now);
    }
    if (value.page === "decisions") return guardRestoredLocation({ page: "history" }, now);
    if (pages.includes(value.page)) {
      if (value.page === "connection" || value.page === "machines") {
        if (typeof value.hash !== "string" || !(value.hash === "#machines" || settingsHash.test(value.hash))) return { page: "home" };
        return guardRestoredLocation({ page: value.page, hash: value.hash }, now);
      }
      return guardRestoredLocation({ page: value.page }, now);
    }
  } catch { /* An unavailable or malformed local preference must not block startup. */ }
  return { page: "home" };
}

export function resolveStartupLocation(location: WorkingLocation, environmentIds: string[]): WorkingLocation {
  if (location.page === "task" && location.environmentId !== null && !environmentIds.includes(location.environmentId)) return { page: "home" };
  if (location.page !== "task" && location.hash?.startsWith("#settings/servers/")) {
    const owner = location.hash.split("/")[2];
    if (owner !== "legacy" && owner !== "new" && !environmentIds.includes(owner)) return { page: "home" };
  }
  return location;
}

export function rememberWorkingLocation(location: WorkingLocation) {
  try { localStorage.setItem(storageKey, JSON.stringify(location)); }
  catch { /* Navigation remains usable when local storage is blocked. */ }
}
