import { useEffect, useRef, useState } from "react";

/**
 * One page-level EventSource against the Java event stream, fanned out to
 * component subscribers by event name.
 *
 * <p>Reconnect is EventSource's own job: it re-dials with Last-Event-ID and the
 * backend replays whatever `platform_event` rows were missed, so a dropped
 * connection never loses task state. Components that fall back to polling
 * should branch on {@link useStreamState} so polling resumes the moment the
 * stream goes down.
 */

export type StreamHandler = (data: unknown) => void;

const EVENTS = ["sync.task", "monitor.alert", "monitor.sample", "rewrite.task"];

const handlers = new Map<string, Set<StreamHandler>>();
const stateSubs = new Set<() => void>();
let source: EventSource | undefined;

export function startEventStream() {
  // jsdom (tests) has no EventSource; and a page without the stream must simply
  // keep polling.
  if (source || typeof EventSource === "undefined") return;
  source = new EventSource("/hgdb/api/v1/events/stream");
  const notify = () => stateSubs.forEach((f) => f());
  source.onopen = notify;
  source.onerror = notify;
  for (const name of EVENTS) {
    source.addEventListener(name, (e) => {
      let data: unknown = (e as MessageEvent).data;
      try {
        data = JSON.parse(String((e as MessageEvent).data));
      } catch {
        // Non-JSON payloads stay raw strings; consumers tolerate both.
      }
      handlers.get(name)?.forEach((h) => h(data));
    });
  }
}

export function stopEventStream() {
  source?.close();
  source = undefined;
}

export function streamOpen(): boolean {
  if (!source || typeof EventSource === "undefined") return false;
  return source.readyState === EventSource.OPEN;
}

/** Subscribe for the lifetime of the calling component. */
export function useStreamEvent(name: string, handler: StreamHandler) {
  const ref = useRef(handler);
  ref.current = handler;
  useEffect(() => {
    let set = handlers.get(name);
    if (!set) {
      set = new Set();
      handlers.set(name, set);
    }
    const h: StreamHandler = (d) => ref.current(d);
    set.add(h);
    return () => {
      set.delete(h);
    };
  }, [name]);
}

/** Re-renders the caller whenever the stream opens or drops; true = live. */
export function useStreamState(): boolean {
  const [, bump] = useState(0);
  useEffect(() => {
    const f = () => bump((v) => v + 1);
    stateSubs.add(f);
    return () => {
      stateSubs.delete(f);
    };
  }, []);
  return streamOpen();
}

/** Wait for one persisted scope snapshot using SSE, with an immediate read to close the race. */
export function waitForSyncSelection<
  T extends { status: string; selectionId?: string; error_json?: string },
>(id: string, read: () => Promise<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    let done = false;
    let set = handlers.get("sync.task");
    if (!set) {
      set = new Set();
      handlers.set("sync.task", set);
    }
    const cleanup = () => {
      done = true;
      clearTimeout(timer);
      set!.delete(handler);
    };
    const check = async () => {
      try {
        const r = await read();
        if (done) return;
        if (r.status === "READY") {
          cleanup();
          resolve(r);
        } else if (r.status === "FAILED") {
          cleanup();
          reject(new Error(r.error_json ?? "范围展开失败"));
        }
      } catch (e) {
        if (!done) {
          cleanup();
          reject(e);
        }
      }
    };
    const handler: StreamHandler = (e) => {
      if ((e as { selectionId?: string }).selectionId === id) void check();
    };
    const timer = setTimeout(() => {
      if (!done) {
        cleanup();
        reject(new Error("范围展开超时，请重试"));
      }
    }, 120000);
    set.add(handler);
    void check();
  });
}
