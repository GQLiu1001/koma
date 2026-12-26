import { useSyncExternalStore } from 'react';
import { api } from './client';
import type { TabId } from '../types/koma';

export interface BgTaskState {
  key: string;
  tab: TabId;
  label: string;
  running: boolean;
  startedAt: number;
  elapsedSec: number;
  log: string;
  exitCode: number | null;
}

const tasks = new Map<string, BgTaskState>();
const listeners = new Set<() => void>();
let activeListSnapshot: BgTaskState[] = [];
let tickerId: number | null = null;

function emit() {
  activeListSnapshot = Array.from(tasks.values()).filter((t) => t.running);
  for (const fn of listeners) fn();
}

function ensureTicker() {
  if (tickerId !== null) return;
  tickerId = window.setInterval(() => {
    let anyRunning = false;
    const now = Date.now();
    for (const [k, t] of tasks.entries()) {
      if (t.running) {
        anyRunning = true;
        const sec = Math.max(0, Math.floor((now - t.startedAt) / 1000));
        if (sec !== t.elapsedSec) {
          tasks.set(k, { ...t, elapsedSec: sec });
        }
      }
    }
    if (anyRunning) {
      emit();
    } else if (tickerId !== null) {
      window.clearInterval(tickerId);
      tickerId = null;
    }
  }, 1000);
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useTask(key: string): BgTaskState | undefined {
  return useSyncExternalStore(
    subscribe,
    () => tasks.get(key),
    () => undefined,
  );
}

export function useRunningTasks(): BgTaskState[] {
  return useSyncExternalStore(
    subscribe,
    () => activeListSnapshot,
    () => [],
  );
}

export function clearTask(key: string) {
  if (tasks.delete(key)) emit();
}

export async function startStreamingTask(opts: {
  key: string;
  tab: TabId;
  label: string;
  nodeId: string;
  command: string;
  headerLine?: string;
  onFinish?: (res: { exit_code: number; output: string }) => void | Promise<void>;
}): Promise<{ exit_code: number; output: string }> {
  const existing = tasks.get(opts.key);
  if (existing?.running) {
    return { exit_code: 0, output: existing.log };
  }

  const prefix = opts.headerLine ?? `$ ${opts.command}\n`;
  const initial: BgTaskState = {
    key: opts.key,
    tab: opts.tab,
    label: opts.label,
    running: true,
    startedAt: Date.now(),
    elapsedSec: 0,
    log: prefix,
    exitCode: null,
  };
  tasks.set(opts.key, initial);
  ensureTicker();
  emit();

  try {
    const res = await api.execStream(opts.nodeId, opts.command, (streamedBody) => {
      const cur = tasks.get(opts.key);
      if (!cur) return;
      tasks.set(opts.key, {
        ...cur,
        log: prefix + streamedBody,
      });
      emit();
    });

    const cur = tasks.get(opts.key);
    const finalLog = `${prefix}${res.output}\n[exit ${res.exit_code}]`;
    if (cur) {
      tasks.set(opts.key, {
        ...cur,
        running: false,
        log: finalLog,
        exitCode: res.exit_code,
      });
      emit();
    }
    if (opts.onFinish) {
      await opts.onFinish(res);
    }
    return res;
  } catch (e) {
    const cur = tasks.get(opts.key);
    const errLog = `${cur?.log || prefix}\nERROR: ${String(e)}`;
    tasks.set(opts.key, {
      ...(cur || initial),
      running: false,
      log: errLog,
      exitCode: -1,
    });
    emit();
    if (opts.onFinish) {
      await opts.onFinish({ exit_code: -1, output: errLog });
    }
    return { exit_code: -1, output: errLog };
  }
}
