"use client";

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
} from "react";
import { useUploadStore } from "./provider.js";
import { isActiveItem } from "./store.js";
import type {
  UploadEventHandlers,
  UploadItem,
  UploadsSnapshot,
  UploadsStore,
} from "./types.js";

/**
 * Default equality for {@link useUploads}: `Object.is`, or element-/key-wise `Object.is` for arrays
 * and plain objects. Items are immutable, so a filtered list compares equal while none of its
 * items changed.
 */
export function shallowEqual(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) {
    return true;
  }
  if (
    typeof left !== "object" ||
    typeof right !== "object" ||
    left === null ||
    right === null
  ) {
    return false;
  }
  if (Array.isArray(left) || Array.isArray(right)) {
    if (
      !Array.isArray(left) ||
      !Array.isArray(right) ||
      left.length !== right.length
    ) {
      return false;
    }
    return left.every((value, index) => Object.is(value, right[index]));
  }
  if (
    Object.getPrototypeOf(left) !== Object.prototype ||
    Object.getPrototypeOf(right) !== Object.prototype
  ) {
    return false;
  }
  const leftRecord = left as Record<string, unknown>;
  const rightRecord = right as Record<string, unknown>;
  const leftKeys = Object.keys(leftRecord);
  if (leftKeys.length !== Object.keys(rightRecord).length) {
    return false;
  }
  return leftKeys.every(
    (key) =>
      Object.hasOwn(rightRecord, key) &&
      Object.is(leftRecord[key], rightRecord[key]),
  );
}

/**
 * Reads the store snapshot, re-rendering only when it changes.
 *
 * With a `selector`, re-renders only when the selected value changes according to `isEqual`
 * (default {@link shallowEqual}), so inline selectors returning new arrays/objects are fine.
 *
 * @example
 * ```tsx
 * const uploading = useUploads((s) => s.items.filter((i) => i.state === "uploading"));
 * ```
 */
export function useUploads<
  TContext = undefined,
  TMeta = undefined,
>(): UploadsSnapshot<TContext, TMeta>;
export function useUploads<TSelected, TContext = undefined, TMeta = undefined>(
  selector: (snapshot: UploadsSnapshot<TContext, TMeta>) => TSelected,
  isEqual?: (previous: TSelected, next: TSelected) => boolean,
): TSelected;
export function useUploads<TSelected, TContext = undefined, TMeta = undefined>(
  selector?: (snapshot: UploadsSnapshot<TContext, TMeta>) => TSelected,
  isEqual: (previous: TSelected, next: TSelected) => boolean = shallowEqual,
): TSelected | UploadsSnapshot<TContext, TMeta> {
  const store = useUploadStore<TContext, TMeta>();
  return useStoreSelector(store, selector, isEqual);
}

function useStoreSelector<TSelected, TContext, TMeta>(
  store: UploadsStore<TContext, TMeta>,
  selector:
    | ((snapshot: UploadsSnapshot<TContext, TMeta>) => TSelected)
    | undefined,
  isEqual: (previous: TSelected, next: TSelected) => boolean,
): TSelected | UploadsSnapshot<TContext, TMeta> {
  const cache = useRef<{
    snapshot: UploadsSnapshot<TContext, TMeta>;
    selector: typeof selector;
    selected: TSelected;
  } | null>(null);

  const getSelection = useCallback(():
    | TSelected
    | UploadsSnapshot<TContext, TMeta> => {
    const snapshot = store.getSnapshot();
    if (selector === undefined) {
      return snapshot;
    }
    const cached = cache.current;
    if (
      cached !== null &&
      cached.snapshot === snapshot &&
      cached.selector === selector
    ) {
      return cached.selected;
    }
    const next = selector(snapshot);
    const selected =
      cached !== null && isEqual(cached.selected, next)
        ? cached.selected
        : next;
    cache.current = {
      selected,
      selector,
      snapshot,
    };
    return selected;
  }, [
    store,
    selector,
    isEqual,
  ]);

  return useSyncExternalStore(store.subscribe, getSelection, getSelection);
}

/**
 * One item by id, or `null` once it's removed (or if it never existed). Re-renders only when that
 * item changes.
 */
export function useUploadItem<TContext = undefined, TMeta = undefined>(
  id: string,
): UploadItem<TContext, TMeta> | null {
  const selector = useCallback(
    (snapshot: UploadsSnapshot<TContext, TMeta>) =>
      snapshot.items.find((item) => item.id === id) ?? null,
    [
      id,
    ],
  );
  return useUploads(selector, Object.is);
}

/** Stable store actions returned by {@link useUploadActions}. */
export type UploadActions<TContext = undefined, TMeta = undefined> = Pick<
  UploadsStore<TContext, TMeta>,
  | "add"
  | "cancel"
  | "remove"
  | "retry"
  | "clear"
  | "cancelAll"
  | "pause"
  | "resume"
>;

/**
 * The store's actions, with references that stay stable for the store's lifetime (safe in
 * dependency arrays). Calling them doesn't subscribe the component to anything.
 *
 * @example
 * ```tsx
 * const { add } = useUploadActions<{ workspaceId: string }>();
 * <input type="file" multiple onChange={(e) => add(e.target.files!, { workspaceId })} />
 * ```
 */
export function useUploadActions<
  TContext = undefined,
  TMeta = undefined,
>(): UploadActions<TContext, TMeta> {
  const store = useUploadStore<TContext, TMeta>();
  return useMemo(
    () => ({
      add: store.add,
      cancel: store.cancel,
      cancelAll: store.cancelAll,
      clear: store.clear,
      pause: store.pause,
      remove: store.remove,
      resume: store.resume,
      retry: store.retry,
    }),
    [
      store,
    ],
  );
}

/**
 * Subscribes to store events from any component (e.g. to show toasts) and unsubscribes on unmount.
 * The latest handlers are always called, so passing inline functions doesn't resubscribe.
 *
 * @example
 * ```tsx
 * useUploadEvents({
 *   onBatchSettled: ({ succeeded, failed }) => toast(`${succeeded} uploaded, ${failed} failed`),
 * });
 * ```
 */
export function useUploadEvents<TContext = undefined, TMeta = undefined>(
  handlers: UploadEventHandlers<TContext, TMeta>,
): void {
  const store = useUploadStore<TContext, TMeta>();
  const latest = useRef(handlers);
  useEffect(() => {
    latest.current = handlers;
  });
  useEffect(() => {
    const unsubscribers = [
      store.on("itemDone", (item) => latest.current.onItemDone?.(item)),
      store.on("itemFailed", (item, error) =>
        latest.current.onItemFailed?.(item, error),
      ),
      store.on("batchSettled", (summary) =>
        latest.current.onBatchSettled?.(summary),
      ),
    ];
    return () => {
      for (const unsubscribe of unsubscribers) {
        unsubscribe();
      }
    };
  }, [
    store,
  ]);
}

/** Aggregate progress of the active items, returned by {@link useUploadSummary}. */
export type UploadSummary = {
  /** Items still `queued`, `preparing`, `uploading`, `paused` or `processing`. */
  readonly active: number;
  /** Every item in the store, including finished ones. */
  readonly total: number;
  /** `uploadedBytes / totalBytes` of the active items, 0–100 (0 when nothing is active). */
  readonly percent: number;
  readonly uploadedBytes: number;
  readonly totalBytes: number;
};

/** Computes an {@link UploadSummary} from a snapshot. Exported for use outside React. */
export function summarizeUploads(
  snapshot: UploadsSnapshot<unknown, unknown>,
): UploadSummary {
  let active = 0;
  let uploadedBytes = 0;
  let totalBytes = 0;
  for (const item of snapshot.items) {
    if (isActiveItem(item)) {
      active += 1;
      uploadedBytes += item.uploadedBytes;
      totalBytes += item.size;
    }
  }
  return {
    active,
    percent:
      totalBytes > 0 ? Math.min(100, (uploadedBytes / totalBytes) * 100) : 0,
    total: snapshot.items.length,
    totalBytes,
    uploadedBytes,
  };
}

/**
 * Aggregate progress of the active items, for a global progress bar. Re-renders only when a
 * number changes.
 */
export function useUploadSummary(): UploadSummary {
  return useUploads(summarizeUploads);
}

/**
 * While `enabled` (default `true`) and any upload is active, asks the browser to confirm before
 * the tab is closed or reloaded — that does stop uploads, unlike client-side navigation.
 */
export function useWarnBeforeUnload(enabled = true): void {
  const hasActive = useUploads((snapshot) => snapshot.items.some(isActiveItem));
  useEffect(() => {
    if (!enabled || !hasActive) {
      return undefined;
    }
    const onBeforeUnload = (event: BeforeUnloadEvent): void => {
      event.preventDefault();
      // Required by older browsers to show the prompt.
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [
    enabled,
    hasActive,
  ]);
}
