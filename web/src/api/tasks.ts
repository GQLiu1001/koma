import { useSyncExternalStore } from 'react';
import { api } from './client';
import type { TabId } from '../types/koma';

export interface TaskJumpContext {
  projId?: string;
  envName?: string;
}

export interface BgTaskState {
  key: string;
  tab: TabId;
  nodeId: string;
  context?: TaskJumpContext;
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
  expectedTarget?: string;
  context?: TaskJumpContext;
  command?: string;
  endpointUrl?: string;
  payload?: unknown;
  headerLine?: string;
  onFinish?: (res: { exit_code: number; output: string }) => void | Promise<void>;
}): Promise<{ exit_code: number; output: string }> {
  const existing = tasks.get(opts.key);
  if (existing?.running) {
    return { exit_code: 0, output: existing.log };
  }

  const prefix = opts.headerLine ?? `$ ${opts.command || ''}\n`;
  const initial: BgTaskState = {
    key: opts.key,
    tab: opts.tab,
    nodeId: opts.nodeId,
    context: opts.context,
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

  let streamResult: { exit_code: number; output: string };
  try {
    const onChunk = (streamedBody: string) => {
      const cur = tasks.get(opts.key);
      if (!cur) return;
      tasks.set(opts.key, {
        ...cur,
        log: prefix + streamedBody,
      });
      emit();
    };
    streamResult = opts.endpointUrl
      ? await api.postStream(opts.endpointUrl, opts.payload ?? {}, onChunk, opts.nodeId, opts.expectedTarget)
      : await api.execStream(opts.nodeId, opts.command || '', onChunk, opts.expectedTarget);

    const cur = tasks.get(opts.key);
    const finalLog = `${prefix}${streamResult.output}\n[exit ${streamResult.exit_code}]`;
    if (cur) {
      tasks.set(opts.key, {
        ...cur,
        running: false,
        log: finalLog,
        exitCode: streamResult.exit_code,
      });
      emit();
    }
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
    streamResult = { exit_code: -1, output: errLog };
  }

  if (opts.onFinish) {
    try {
      await opts.onFinish(streamResult);
    } catch (cbErr) {
      console.error('Background task onFinish callback error:', cbErr);
    }
  }
  return streamResult;
}
