import {
  createUploader,
  type EventUnsubscribe,
  type Upload,
  type Uploader,
  type UploadOptions,
  type UploadSource,
  UploadValidationError,
} from "@upflowi/core";
import {
  ItemCancelledError,
  ItemDuplicateFileIdError,
  ItemFinalizeError,
  ItemPrepareError,
  ItemUploadError,
  ItemValidationError,
  type UploadItemError,
  UploadStoreDestroyedError,
} from "./errors.js";
import type {
  AddContextArgs,
  BatchSummary,
  UploadItem,
  UploadItemState,
  UploadStoreConfig,
  UploadsSnapshot,
  UploadsStore,
  UploadsStoreEventMap,
} from "./types.js";

const DEFAULT_PROGRESS_THROTTLE_MS = 100;
/** Mirrors `@upflowi/core`'s default `concurrency`, used when `config.uploader` doesn't set one. */
const DEFAULT_CONCURRENCY = 3;

const ACTIVE_STATES: ReadonlySet<UploadItemState> = new Set<UploadItemState>([
  "queued",
  "preparing",
  "uploading",
  "paused",
  "processing",
]);

/** Whether `item` still has work in flight (`queued`, `preparing`, `uploading`, `paused` or `processing`). */
export function isActiveItem(item: {
  readonly state: UploadItemState;
}): boolean {
  return ACTIVE_STATES.has(item.state);
}

type Mutable<T> = {
  -readonly [K in keyof T]: T[K];
};

type Entry<TContext, TMeta> = {
  item: UploadItem<TContext, TMeta>;
  /** Bumped whenever the current run is superseded (cancel, remove, retry, destroy): stale async results are dropped. */
  run: number;
  controller: AbortController | undefined;
  upload: Upload | undefined;
  /** The core `fileId` of the current transfer, while one is in flight. */
  fileId: string | undefined;
  removeTimer: ReturnType<typeof setTimeout> | undefined;
  /** Whether this entry occupies one of the `concurrency` slots (from `prepare` until its transfer ends). */
  holdsSlot: boolean;
};

function freezeItem<TContext, TMeta>(
  item: UploadItem<TContext, TMeta>,
): UploadItem<TContext, TMeta> {
  return Object.freeze(item);
}

function toFileArray(files: readonly File[] | FileList): File[] {
  return Array.from(files);
}

function fileSource(fileId: string, file: File): UploadSource {
  return {
    fileId,
    async read(range) {
      // Hand over the File itself for a whole-file read so its name/type survive (a form upload
      // uses the name as the multipart filename); slice for a multipart part.
      if (range.start === 0 && range.end >= file.size) {
        return file;
      }
      return file.slice(range.start, range.end);
    },
    size: file.size,
  };
}

/**
 * Creates an app-wide upload store, independent of React. Create it at module level (or let
 * `<UploadProvider config>` do it) so uploads outlive the component that started them.
 *
 * The underlying core `Uploader` is created lazily on the first `add`, never on import, so this is
 * safe to call during SSR. Each file goes `validate` → `prepare` → core transfer → `finalize`.
 *
 * @example
 * ```ts
 * const store = createUploadStore<{ workspaceId: string }, { assetId: string }>({
 *   uploader: { concurrency: 3, transport: createXhrTransport() },
 *   validate: (file) => (file.size > MAX_BYTES ? "too_large" : null),
 *   prepare: async (file, { workspaceId }, { signal }) => {
 *     const res = await presign(workspaceId, file, signal);
 *     return {
 *       fileId: res.assetId,
 *       options: { url: res.url, fields: res.fields },
 *       meta: { assetId: res.assetId },
 *     };
 *   },
 *   finalize: async (item) => confirmUpload(item.context.workspaceId, item.meta!.assetId),
 *   removeCompletedAfterMs: 3000,
 * });
 *
 * const ids = store.add(input.files!, { workspaceId: "ws_1" });
 * const unsubscribe = store.subscribe(() => render(store.getSnapshot().items));
 * ```
 */
export function createUploadStore<TContext = undefined, TMeta = undefined>(
  config: UploadStoreConfig<TContext, TMeta>,
): UploadsStore<TContext, TMeta> {
  type Item = UploadItem<TContext, TMeta>;
  type EventMap = UploadsStoreEventMap<TContext, TMeta>;

  const progressThrottleMs =
    config.progressThrottleMs ?? DEFAULT_PROGRESS_THROTTLE_MS;

  const entries = new Map<string, Entry<TContext, TMeta>>();
  const changeListeners = new Set<() => void>();
  const eventListeners: {
    [K in keyof EventMap]: Set<EventMap[K]>;
  } = {
    batchSettled: new Set(),
    itemDone: new Set(),
    itemFailed: new Set(),
  };

  let uploader: Uploader | undefined;
  let uploaderUnsubscribers: EventUnsubscribe[] = [];
  /** Core `fileId` → the entry (and run) whose transfer it is. Only holds transfers in flight. */
  const transfers = new Map<
    string,
    {
      entry: Entry<TContext, TMeta>;
      run: number;
    }
  >();
  /**
   * Slot scheduling. A slot covers `prepare` *and* the transfer, so `prepare` (e.g. signing a
   * presigned URL) runs right before the bytes move: the backend sees at most `concurrency` presign
   * calls at once, and a URL can't expire while its file waits in a queue.
   */
  let concurrency = DEFAULT_CONCURRENCY;
  let running = 0;
  const waiting: Array<{
    entry: Entry<TContext, TMeta>;
    run: number;
  }> = [];
  let pumpScheduled = false;
  let snapshot: UploadsSnapshot<TContext, TMeta> | undefined;
  let destroyed = false;
  let idCounter = 0;
  /** Items that settled since the store was last idle, keyed by id (latest state wins). */
  const wave = new Map<string, Item>();

  const pendingProgress = new Map<
    string,
    {
      percent: number;
      uploadedBytes: number;
    }
  >();
  let progressTimer: ReturnType<typeof setTimeout> | undefined;
  let lastProgressFlushAt = Number.NEGATIVE_INFINITY;

  // --- internals ---------------------------------------------------------------------------

  function nextId(prefix: string): string {
    idCounter += 1;
    return `${prefix}_${Date.now().toString(36)}_${idCounter.toString(36)}`;
  }

  function getUploader(): Uploader {
    if (uploader === undefined) {
      const uploaderConfig =
        typeof config.uploader === "function"
          ? config.uploader()
          : config.uploader;
      concurrency = Math.max(
        1,
        uploaderConfig.concurrency ?? DEFAULT_CONCURRENCY,
      );
      uploader = createUploader(uploaderConfig);
      subscribeToUploader(uploader);
      // Started once, up front: this store already limits how many transfers it hands to core.
      uploader.start();
    }
    return uploader;
  }

  function notify(): void {
    snapshot = undefined;
    for (const listener of [
      ...changeListeners,
    ]) {
      listener();
    }
  }

  function safeCall(callback: () => void): void {
    try {
      callback();
    } catch {
      // A throwing consumer callback must never corrupt the store's state machine.
    }
  }

  function emit<TEvent extends keyof EventMap>(
    event: TEvent,
    ...args: Parameters<EventMap[TEvent]>
  ): void {
    if (destroyed) {
      return;
    }
    for (const listener of [
      ...eventListeners[event],
    ]) {
      safeCall(() => (listener as (...a: typeof args) => void)(...args));
    }
  }

  function patch(
    entry: Entry<TContext, TMeta>,
    changes: Partial<Mutable<Item>>,
  ): void {
    entry.item = freezeItem({
      ...entry.item,
      ...changes,
    });
  }

  function detachUpload(entry: Entry<TContext, TMeta>): void {
    if (
      entry.fileId !== undefined &&
      transfers.get(entry.fileId)?.entry === entry
    ) {
      transfers.delete(entry.fileId);
    }
    entry.fileId = undefined;
    entry.upload = undefined;
    pendingProgress.delete(entry.item.id);
  }

  function supersede(entry: Entry<TContext, TMeta>): void {
    entry.run += 1;
    entry.controller?.abort();
    entry.controller = undefined;
    detachUpload(entry);
    releaseSlot(entry);
  }

  function releaseSlot(entry: Entry<TContext, TMeta>): void {
    if (!entry.holdsSlot) {
      return;
    }
    entry.holdsSlot = false;
    running -= 1;
    // Deferred so a release in the middle of another state change never re-enters it.
    if (!pumpScheduled) {
      pumpScheduled = true;
      queueMicrotask(() => {
        pumpScheduled = false;
        pump();
      });
    }
  }

  function enqueue(entry: Entry<TContext, TMeta>): void {
    patch(entry, {
      error: null,
      meta: null,
      percent: 0,
      state: "queued",
      uploadedBytes: 0,
    });
    waiting.push({
      entry,
      run: entry.run,
    });
  }

  /** Starts `prepare` for queued entries, in FIFO order, while slots are free. */
  function pump(): void {
    while (!destroyed && running < concurrency && waiting.length > 0) {
      const next = waiting.shift();
      if (
        next === undefined ||
        !isCurrent(next.entry, next.run) ||
        next.entry.item.state !== "queued"
      ) {
        continue;
      }
      next.entry.holdsSlot = true;
      running += 1;
      void prepareEntry(next.entry, next.run);
    }
  }

  function isCurrent(entry: Entry<TContext, TMeta>, run: number): boolean {
    return (
      !destroyed && entries.get(entry.item.id) === entry && entry.run === run
    );
  }

  function settle(entry: Entry<TContext, TMeta>): void {
    wave.set(entry.item.id, entry.item);
  }

  function checkIdle(): void {
    if (destroyed || wave.size === 0) {
      return;
    }
    for (const entry of entries.values()) {
      if (isActiveItem(entry.item)) {
        return;
      }
    }
    const items = [
      ...wave.values(),
    ];
    wave.clear();
    const summary: BatchSummary<TContext, TMeta> = Object.freeze({
      cancelled: items.filter((item) => item.state === "cancelled").length,
      failed: items.filter((item) => item.state === "failed").length,
      items: Object.freeze(items),
      succeeded: items.filter((item) => item.state === "done").length,
    });
    safeCall(() => config.onBatchSettled?.(summary));
    emit("batchSettled", summary);
  }

  function fail(entry: Entry<TContext, TMeta>, error: UploadItemError): void {
    supersede(entry);
    patch(entry, {
      error,
      state: "failed",
    });
    settle(entry);
    notify();
    const item = entry.item;
    if (!destroyed) {
      safeCall(() => config.onItemFailed?.(item, error));
    }
    emit("itemFailed", item, error);
    checkIdle();
  }

  function succeed(entry: Entry<TContext, TMeta>): void {
    entry.controller = undefined;
    patch(entry, {
      percent: 100,
      state: "done",
      uploadedBytes: entry.item.size,
    });
    settle(entry);
    const delay = config.removeCompletedAfterMs;
    if (delay !== undefined) {
      const id = entry.item.id;
      entry.removeTimer = setTimeout(() => {
        entry.removeTimer = undefined;
        remove(id);
      }, delay);
    }
    notify();
    const item = entry.item;
    safeCall(() => config.onItemDone?.(item));
    emit("itemDone", item);
    checkIdle();
  }

  function flushProgress(): void {
    progressTimer = undefined;
    lastProgressFlushAt = Date.now();
    let changed = false;
    for (const [id, progress] of pendingProgress) {
      const entry = entries.get(id);
      if (
        entry !== undefined &&
        (entry.item.state === "uploading" || entry.item.state === "paused")
      ) {
        patch(entry, progress);
        changed = true;
      }
    }
    pendingProgress.clear();
    if (changed) {
      notify();
    }
  }

  function scheduleProgress(): void {
    if (progressTimer !== undefined) {
      return;
    }
    const wait = lastProgressFlushAt + progressThrottleMs - Date.now();
    if (wait <= 0) {
      flushProgress();
      return;
    }
    progressTimer = setTimeout(flushProgress, wait);
  }

  async function finalizeEntry(
    entry: Entry<TContext, TMeta>,
    run: number,
  ): Promise<void> {
    const finalize = config.finalize;
    if (finalize === undefined) {
      succeed(entry);
      return;
    }
    const controller = new AbortController();
    entry.controller = controller;
    patch(entry, {
      percent: 100,
      state: "processing",
      uploadedBytes: entry.item.size,
    });
    notify();
    try {
      await finalize(entry.item, {
        itemId: entry.item.id,
        signal: controller.signal,
      });
    } catch (caught) {
      if (isCurrent(entry, run)) {
        fail(
          entry,
          new ItemFinalizeError({
            cause: caught,
          }),
        );
      }
      return;
    }
    if (isCurrent(entry, run)) {
      succeed(entry);
    }
  }

  /**
   * Core may start (or reject) a transfer synchronously inside `uploader.add`, before a listener on
   * the returned `Upload` could be attached — so events are observed once, at the uploader level,
   * and routed by `fileId` to the transfer registered just before `add`.
   */
  function subscribeToUploader(target: Uploader): void {
    const current = (fileId: string): Entry<TContext, TMeta> | undefined => {
      const transfer = transfers.get(fileId);
      return transfer !== undefined && isCurrent(transfer.entry, transfer.run)
        ? transfer.entry
        : undefined;
    };
    const setState = (fileId: string, state: UploadItemState): void => {
      const entry = current(fileId);
      if (entry !== undefined) {
        flushPendingFor(entry);
        patch(entry, {
          state,
        });
        notify();
      }
    };
    uploaderUnsubscribers = [
      target.on("started", ({ fileId }) => setState(fileId, "uploading")),
      target.on("resumed", ({ fileId }) => setState(fileId, "uploading")),
      target.on("paused", ({ fileId }) => setState(fileId, "paused")),
      target.on("progress", (progress) => {
        const entry = current(progress.fileId);
        if (entry !== undefined) {
          pendingProgress.set(entry.item.id, {
            percent: progress.percent,
            uploadedBytes: progress.loadedBytes,
          });
          scheduleProgress();
        }
      }),
      target.on("completed", ({ fileId }) => {
        const transfer = transfers.get(fileId);
        const entry = current(fileId);
        if (transfer !== undefined && entry !== undefined) {
          detachUpload(entry);
          releaseSlot(entry);
          void finalizeEntry(entry, transfer.run);
        }
      }),
      target.on("failed", ({ fileId, error }) => {
        const entry = current(fileId);
        if (entry !== undefined) {
          fail(
            entry,
            new ItemUploadError({
              cause: error,
            }),
          );
        }
      }),
      target.on("cancelled", ({ fileId }) => {
        // Only reached when core cancelled on its own (e.g. a `signal` passed in `options`): a
        // cancel issued through this store unregisters the transfer first.
        const entry = current(fileId);
        if (entry !== undefined) {
          markCancelled(entry);
          notify();
          checkIdle();
        }
      }),
    ];
  }

  function startTransfer(
    entry: Entry<TContext, TMeta>,
    run: number,
    fileId: string,
    options: UploadOptions,
  ): void {
    const target = getUploader();
    if (transfers.has(fileId)) {
      fail(entry, new ItemDuplicateFileIdError(fileId));
      return;
    }
    entry.fileId = fileId;
    transfers.set(fileId, {
      entry,
      run,
    });
    try {
      const upload = target.add({
        options,
        source: fileSource(fileId, entry.item.file),
      });
      // `add` may already have settled the transfer synchronously (e.g. a validation failure).
      if (isCurrent(entry, run) && entry.fileId === fileId) {
        entry.upload = upload;
      }
    } catch (caught) {
      if (isCurrent(entry, run)) {
        // The only synchronous rejection core's `add` makes is a `fileId` it still tracks (e.g. a
        // just-settled transfer core hasn't released yet).
        fail(
          entry,
          caught instanceof UploadValidationError && caught.fileId === fileId
            ? new ItemDuplicateFileIdError(fileId, {
                cause: caught,
              })
            : new ItemUploadError({
                cause: caught,
              }),
        );
      }
    }
  }

  function flushPendingFor(entry: Entry<TContext, TMeta>): void {
    const progress = pendingProgress.get(entry.item.id);
    if (progress !== undefined) {
      pendingProgress.delete(entry.item.id);
      patch(entry, progress);
    }
  }

  /** Runs `validate`; returns whether the entry may proceed (otherwise it's already `failed`). */
  function validateEntry(entry: Entry<TContext, TMeta>): boolean {
    let reason: string | null;
    try {
      reason = config.validate?.(entry.item.file) ?? null;
    } catch (caught) {
      reason = caught instanceof Error ? caught.message : String(caught);
    }
    if (reason !== null) {
      fail(entry, new ItemValidationError(reason));
      return false;
    }
    return true;
  }

  async function prepareEntry(
    entry: Entry<TContext, TMeta>,
    run: number,
  ): Promise<void> {
    const file = entry.item.file;
    const controller = new AbortController();
    entry.controller = controller;
    patch(entry, {
      state: "preparing",
    });
    notify();

    let prepared: Awaited<ReturnType<typeof config.prepare>>;
    try {
      prepared = await config.prepare(file, entry.item.context, {
        itemId: entry.item.id,
        signal: controller.signal,
      });
    } catch (caught) {
      if (isCurrent(entry, run)) {
        fail(
          entry,
          new ItemPrepareError({
            cause: caught,
          }),
        );
      }
      return;
    }
    // Cancelled, removed, retried or destroyed while `prepare` ran: never start the transfer.
    if (!isCurrent(entry, run)) {
      return;
    }
    if (prepared instanceof Error) {
      fail(
        entry,
        new ItemPrepareError({
          cause: prepared,
        }),
      );
      return;
    }

    entry.controller = undefined;
    patch(entry, {
      meta: prepared.meta ?? null,
    });
    notify();
    // Core has a free slot (this store never hands it more than `concurrency` transfers), so it
    // emits `started` synchronously and the item moves straight to `uploading`.
    startTransfer(entry, run, prepared.fileId, prepared.options);
  }

  function markCancelled(entry: Entry<TContext, TMeta>): void {
    supersede(entry);
    patch(entry, {
      error: new ItemCancelledError(),
      state: "cancelled",
    });
    settle(entry);
  }

  function cancelEntry(entry: Entry<TContext, TMeta>): boolean {
    if (!isActiveItem(entry.item)) {
      return false;
    }
    const upload = entry.upload;
    markCancelled(entry);
    upload?.cancel();
    return true;
  }

  function assertAlive(): void {
    if (destroyed) {
      throw new UploadStoreDestroyedError();
    }
  }

  // --- public API --------------------------------------------------------------------------

  function add(
    files: readonly File[] | FileList,
    ...contextArgs: AddContextArgs<TContext>
  ): readonly string[] {
    assertAlive();
    const list = toFileArray(files);
    if (list.length === 0) {
      return [];
    }
    getUploader();
    const context = contextArgs[0] as TContext;
    const batchId = nextId("batch");
    const createdAt = Date.now();
    const created: Entry<TContext, TMeta>[] = list.map((file) => {
      const entry: Entry<TContext, TMeta> = {
        controller: undefined,
        fileId: undefined,
        holdsSlot: false,
        item: freezeItem<TContext, TMeta>({
          batchId,
          context,
          createdAt,
          error: null,
          file,
          id: nextId("upl"),
          meta: null,
          name: file.name,
          percent: 0,
          size: file.size,
          state: "queued",
          type: file.type,
          uploadedBytes: 0,
        }),
        removeTimer: undefined,
        run: 0,
        upload: undefined,
      };
      entries.set(entry.item.id, entry);
      return entry;
    });
    // Validation is synchronous and local, so a rejected file fails before `add` returns.
    for (const entry of created) {
      if (validateEntry(entry)) {
        enqueue(entry);
      }
    }
    pump();
    notify();
    checkIdle();
    return created.map((entry) => entry.item.id);
  }

  function cancel(id: string): void {
    const entry = entries.get(id);
    if (entry !== undefined && cancelEntry(entry)) {
      notify();
      checkIdle();
    }
  }

  function pause(id: string): void {
    const entry = entries.get(id);
    if (entry?.item.state === "uploading") {
      entry.upload?.pause();
    }
  }

  function resume(id: string): void {
    const entry = entries.get(id);
    if (entry?.item.state === "paused") {
      entry.upload?.resume();
    }
  }

  function remove(id: string): void {
    const entry = entries.get(id);
    if (entry === undefined) {
      return;
    }
    cancelEntry(entry);
    supersede(entry);
    if (entry.removeTimer !== undefined) {
      clearTimeout(entry.removeTimer);
      entry.removeTimer = undefined;
    }
    entries.delete(id);
    notify();
    checkIdle();
  }

  function retry(id: string): void {
    assertAlive();
    const entry = entries.get(id);
    if (entry === undefined || entry.item.state !== "failed") {
      return;
    }
    supersede(entry);
    wave.delete(id);
    if (validateEntry(entry)) {
      enqueue(entry);
      pump();
      notify();
    }
  }

  function clear(filter?: (item: Item) => boolean): void {
    let changed = false;
    for (const [id, entry] of [
      ...entries,
    ]) {
      if (
        isActiveItem(entry.item) ||
        (filter !== undefined && !filter(entry.item))
      ) {
        continue;
      }
      if (entry.removeTimer !== undefined) {
        clearTimeout(entry.removeTimer);
      }
      entries.delete(id);
      changed = true;
    }
    if (changed) {
      notify();
    }
  }

  function cancelAll(): void {
    let changed = false;
    for (const entry of entries.values()) {
      changed = cancelEntry(entry) || changed;
    }
    if (changed) {
      notify();
      checkIdle();
    }
  }

  function destroy(): void {
    if (destroyed) {
      return;
    }
    destroyed = true;
    for (const entry of entries.values()) {
      cancelEntry(entry);
      supersede(entry);
      if (entry.removeTimer !== undefined) {
        clearTimeout(entry.removeTimer);
        entry.removeTimer = undefined;
      }
    }
    for (const unsubscribe of uploaderUnsubscribers) {
      unsubscribe();
    }
    uploaderUnsubscribers = [];
    transfers.clear();
    waiting.length = 0;
    uploader?.cancel();
    uploader = undefined;
    if (progressTimer !== undefined) {
      clearTimeout(progressTimer);
      progressTimer = undefined;
    }
    pendingProgress.clear();
    wave.clear();
    // One last notification so subscribers render the cancelled state, then let go of everyone.
    notify();
    changeListeners.clear();
    for (const listeners of Object.values(eventListeners)) {
      listeners.clear();
    }
  }

  function getSnapshot(): UploadsSnapshot<TContext, TMeta> {
    if (snapshot === undefined) {
      snapshot = Object.freeze({
        items: Object.freeze(
          Array.from(entries.values(), (entry) => entry.item),
        ),
      });
    }
    return snapshot;
  }

  function subscribe(listener: () => void): () => void {
    if (destroyed) {
      return () => {};
    }
    changeListeners.add(listener);
    return () => {
      changeListeners.delete(listener);
    };
  }

  function on<TEvent extends keyof EventMap>(
    event: TEvent,
    listener: EventMap[TEvent],
  ): () => void {
    if (destroyed) {
      return () => {};
    }
    const listeners = eventListeners[event] as Set<EventMap[TEvent]>;
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }

  return {
    add,
    cancel,
    cancelAll,
    clear,
    destroy,
    get destroyed() {
      return destroyed;
    },
    getSnapshot,
    on,
    pause,
    remove,
    resume,
    retry,
    subscribe,
  };
}
