import { exactConsoleDate } from "../lib/date-display";
import { useCallback, useEffect, useRef, useState } from "react";
import { apiRequest } from "../api/client";

export function items<T = Record<string, unknown>>(value: unknown): T[] {
  if (Array.isArray(value)) return value as T[];
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    for (const key of ["items", "data", "results"]) if (Array.isArray(record[key])) return record[key] as T[];
  }
  return [];
}

export function useConditionalPolling(
  active: boolean,
  reload: () => Promise<unknown>,
  intervalMs = 5_000,
) {
  const mounted = useRef(false);
  const activeRef = useRef(active);
  const reloadRef = useRef(reload);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const runningRef = useRef(false);
  const scheduleRef = useRef<(delay?: number) => void>(() => {});
  const clearRef = useRef<() => void>(() => {});
  activeRef.current = active;
  reloadRef.current = reload;

  useEffect(() => {
    mounted.current = true;
    const clear = () => {
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
    const schedule = (delay = intervalMs) => {
      if (!mounted.current || !activeRef.current || document.hidden ||
          runningRef.current || timerRef.current !== null) return;
      timerRef.current = setTimeout(() => {
        timerRef.current = null;
        void run();
      }, delay);
    };
    const run = async () => {
      if (!mounted.current || !activeRef.current || document.hidden || runningRef.current) return;
      runningRef.current = true;
      try { await reloadRef.current(); }
      catch { /* next poll retries */ }
      finally { runningRef.current = false; }
      if (mounted.current && activeRef.current && !document.hidden) schedule(intervalMs);
    };
    const visibility = () => {
      if (document.hidden) clear();
      else if (activeRef.current) schedule(0);
    };
    scheduleRef.current = schedule;
    clearRef.current = clear;
    document.addEventListener("visibilitychange", visibility);
    schedule(intervalMs);
    return () => {
      mounted.current = false;
      clear();
      document.removeEventListener("visibilitychange", visibility);
      scheduleRef.current = () => {};
      clearRef.current = () => {};
    };
  }, [intervalMs]);

  useEffect(() => {
    if (active) scheduleRef.current(intervalMs);
    else clearRef.current();
  }, [active, intervalMs]);
}

export function useApi<T>(path: string | undefined, initial?: T) {
  const [data, setData] = useState<T | undefined>(initial);
  const [loading, setLoading] = useState(Boolean(path));
  const [error, setError] = useState<unknown>();
  const requestSequence = useRef(0);
  const pathRef = useRef(path);
  const previouslyLoadedPath = useRef(path);
  // A stale promise must not mutate data even after the caller changes the
  // path, before the effect for the new path has had a chance to run.
  pathRef.current = path;

  const reload = useCallback(async () => {
    const sequence = ++requestSequence.current;
    if (!path) {
      setData(undefined);
      setLoading(false);
      setError(undefined);
      return;
    }
    setLoading(true);
    setError(undefined);
    try {
      const value = await apiRequest<T>(path);
      if (sequence === requestSequence.current && pathRef.current === path) {
        setData(value);
      }
    } catch (cause) {
      if (sequence === requestSequence.current && pathRef.current === path) {
        setError(cause);
      }
    } finally {
      if (sequence === requestSequence.current && pathRef.current === path) {
        setLoading(false);
      }
    }
  }, [path]);

  useEffect(() => {
    // Avoid displaying a previous tenant/resource's data while loading another
    // path; ignore responses arriving after cleanup/unmount.
    if (previouslyLoadedPath.current !== path) {
      previouslyLoadedPath.current = path;
      setData(undefined);
    }
    void reload();
    return () => { requestSequence.current += 1; };
  }, [reload, path]);

  return { data, setData, loading, error, reload };
}

export function asRecord(value: unknown): Record<string, unknown> { return value && typeof value === "object" ? value as Record<string, unknown> : {}; }
export function text(value: unknown, fallback = "—") { if (typeof value === "string" && value) return value; if (typeof value === "number" || typeof value === "bigint") return String(value); return fallback; }
export function idOf(value: Record<string, unknown>) { return text(value.id, ""); }
export function numberOf(value: unknown, fallback = 0) { const parsed = typeof value === "number" ? value : Number(value); return Number.isFinite(parsed) ? parsed : fallback; }
export function formatBytes(value: unknown) { const n = numberOf(value, NaN); if (!Number.isFinite(n)) return "—"; if (n < 1024) return `${n} B`; const units = ["KiB","MiB","GiB","TiB"]; let current = n / 1024; let unit = units[0]; for (let i=1; i<units.length && current >= 1024; i++) { current /= 1024; unit = units[i]; } return `${current >= 10 ? current.toFixed(0) : current.toFixed(1)} ${unit}`; }
export const formatDate = exactConsoleDate;
