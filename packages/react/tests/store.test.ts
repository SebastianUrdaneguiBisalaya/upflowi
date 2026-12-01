import { HttpError } from "@upflowi/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type BatchSummary,
  createUploadStore,
  ItemCancelledError,
  ItemDuplicateFileIdError,
  ItemFinalizeError,
  ItemPrepareError,
  ItemUploadError,
  ItemValidationError,
  type UploadStoreConfig,
  UploadStoreDestroyedError,
} from "../src/index.js";
import { createFakeTransport, deferred, flush, makeFile } from "./helpers.js";

type Ctx = {
  workspaceId: string;
};
type Meta = {
  assetId: string;
};

function setup(
  overrides: Partial<UploadStoreConfig<Ctx, Meta>> = {},
  concurrency = 2,
) {
  const fake = createFakeTransport();
  const onBatchSettled = vi.fn<(summary: BatchSummary<Ctx, Meta>) => void>();
  const onItemDone = vi.fn();
  const onItemFailed = vi.fn();
  const store = createUploadStore<Ctx, Meta>({
    onBatchSettled,
    onItemDone,
    onItemFailed,
    prepare: async (file, context) => ({
      fileId: `${context.workspaceId}/${file.name}`,
      meta: {
        assetId: `asset-${file.name}`,
      },
      options: {
        url: `https://storage.test/${file.name}`,
      },
    }),
    uploader: {
      concurrency,
      retry: {
        maxAttempts: 1,
      },
      transport: fake.transport,
    },
    ...overrides,
  });
  const stateOf = (id: string | undefined) =>
    store.getSnapshot().items.find((item) => item.id === id)?.state;
  return {
    ...fake,
    onBatchSettled,
    onItemDone,
    onItemFailed,
    stateOf,
    store,
  };
}

const ctx: Ctx = {
  workspaceId: "ws",
};

afterEach(() => {
  vi.useRealTimers();
});

describe("createUploadStore", () => {
  it("creates the core uploader lazily, on the first add", () => {
    const uploaderConfig = vi.fn(() => ({}));
    const store = createUploadStore<Ctx>({
      prepare: async () => new Error("unused"),
      uploader: uploaderConfig,
    });
    expect(uploaderConfig).not.toHaveBeenCalled();
    store.add(
      [
        makeFile("a.txt"),
      ],
      ctx,
    );
    expect(uploaderConfig).toHaveBeenCalledTimes(1);
    store.add(
      [
        makeFile("b.txt"),
      ],
      ctx,
    );
    expect(uploaderConfig).toHaveBeenCalledTimes(1);
  });

  it("uploads several files respecting the core concurrency", async () => {
    const { store, requests, stateOf, onBatchSettled, onItemDone } = setup();
    const ids = store.add(
      [
        makeFile("a.txt"),
        makeFile("b.txt"),
        makeFile("c.txt"),
      ],
      ctx,
    );
    expect(ids).toHaveLength(3);
    // Only `concurrency` files get a slot (and run `prepare`); the rest wait.
    expect(ids.map(stateOf)).toEqual([
      "preparing",
      "preparing",
      "queued",
    ]);

    await flush();
    expect(requests).toHaveLength(2);
    expect(ids.map(stateOf)).toEqual([
      "uploading",
      "uploading",
      "queued",
    ]);
    const item = store.getSnapshot().items[0];
    expect(item?.meta).toEqual({
      assetId: "asset-a.txt",
    });
    expect(item?.context).toBe(ctx);
    expect(new Set(store.getSnapshot().items.map((i) => i.batchId)).size).toBe(
      1,
    );

    requests[0]?.succeed();
    await flush();
    expect(stateOf(ids[0])).toBe("done");
    expect(requests).toHaveLength(3);
    expect(stateOf(ids[2])).toBe("uploading");

    requests[1]?.succeed();
    requests[2]?.succeed();
    await flush();
    expect(ids.map(stateOf)).toEqual([
      "done",
      "done",
      "done",
    ]);
    expect(onItemDone).toHaveBeenCalledTimes(3);
    expect(onBatchSettled).toHaveBeenCalledTimes(1);
    expect(onBatchSettled.mock.calls[0]?.[0]).toMatchObject({
      cancelled: 0,
      failed: 0,
      succeeded: 3,
    });
  });

  it("runs prepare only when a slot frees, never more than concurrency at once", async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const prepared: string[] = [];
    const { store, requests } = setup(
      {
        prepare: async (file) => {
          inFlight += 1;
          maxInFlight = Math.max(maxInFlight, inFlight);
          await flush(2);
          inFlight -= 1;
          prepared.push(file.name);
          return {
            fileId: file.name,
            options: {
              url: `https://storage.test/${file.name}`,
            },
          };
        },
      },
      3,
    );
    const files = Array.from({
      length: 50,
    }).map((_, index) => makeFile(`f${index}.txt`));
    store.add(files, ctx);
    await flush();
    expect(prepared).toHaveLength(3);
    expect(requests).toHaveLength(3);

    // Each finished transfer frees a slot: exactly one more `prepare`, immediately followed by
    // its transfer — a presigned URL is never signed long before it's used.
    for (let index = 0; index < 47; index += 1) {
      requests[index]?.succeed();
      await flush();
      expect(prepared).toHaveLength(4 + index);
      expect(requests).toHaveLength(4 + index);
    }
    expect(maxInFlight).toBeLessThanOrEqual(3);
    for (const request of requests.slice(47)) {
      request.succeed();
    }
    await flush();
    expect(
      store.getSnapshot().items.every((item) => item.state === "done"),
    ).toBe(true);
  });

  it("frees the slot when prepare fails so the next file proceeds", async () => {
    const { store, requests, stateOf } = setup(
      {
        prepare: async (file) => {
          if (file.name === "bad.txt") {
            throw new Error("nope");
          }
          return {
            fileId: file.name,
            options: {
              url: "https://storage.test/x",
            },
          };
        },
      },
      1,
    );
    const [bad, good] = store.add(
      [
        makeFile("bad.txt"),
        makeFile("good.txt"),
      ],
      ctx,
    );
    expect(stateOf(good)).toBe("queued");
    await flush();
    expect(stateOf(bad)).toBe("failed");
    expect(stateOf(good)).toBe("uploading");
    expect(requests).toHaveLength(1);
  });

  it("never prepares a file cancelled while queued", async () => {
    const prepare = vi.fn(async (file: File) => ({
      fileId: file.name,
      options: {
        url: "https://storage.test/x",
      },
    }));
    const { store, requests, stateOf } = setup(
      {
        prepare,
      },
      1,
    );
    const [first, second] = store.add(
      [
        makeFile("a.txt"),
        makeFile("b.txt"),
      ],
      ctx,
    );
    store.cancel(second as string);
    await flush();
    requests[0]?.succeed();
    await flush();
    expect(stateOf(first)).toBe("done");
    expect(stateOf(second)).toBe("cancelled");
    expect(prepare).toHaveBeenCalledTimes(1);
  });

  it("fails with duplicate_file_id before reaching core", async () => {
    const { store, requests, stateOf, onItemFailed } = setup({
      prepare: async () => ({
        fileId: "same-id",
        options: {
          url: "https://storage.test/x",
        },
      }),
    });
    const [first, second] = store.add(
      [
        makeFile("a.txt"),
        makeFile("b.txt"),
      ],
      ctx,
    );
    await flush();
    expect(stateOf(first)).toBe("uploading");
    expect(stateOf(second)).toBe("failed");
    const error = store.getSnapshot().items[1]?.error;
    expect(error).toBeInstanceOf(ItemDuplicateFileIdError);
    expect(error).toMatchObject({
      code: "duplicate_file_id",
      fileId: "same-id",
    });
    expect(requests).toHaveLength(1);
    expect(onItemFailed).toHaveBeenCalledWith(
      expect.objectContaining({
        id: second,
      }),
      error,
    );
  });

  it("sends the File itself so its name and type survive", async () => {
    const { store, requests } = setup();
    const file = makeFile("photo.png", 10, "image/png");
    store.add(
      [
        file,
      ],
      ctx,
    );
    await flush();
    expect(requests[0]?.request.body).toBe(file);
    expect(requests[0]?.request.url).toBe("https://storage.test/photo.png");
  });

  it("fails validation without preparing or uploading", async () => {
    const prepare = vi.fn();
    const { store, requests, onItemFailed, onBatchSettled } = setup({
      prepare,
      validate: (file) => (file.size > 50 ? "too_large" : null),
    });
    const [id] = store.add(
      [
        makeFile("big.txt", 100),
      ],
      ctx,
    );
    await flush();
    const item = store.getSnapshot().items[0];
    expect(item?.id).toBe(id);
    expect(item?.state).toBe("failed");
    expect(item?.error).toBeInstanceOf(ItemValidationError);
    expect(item?.error?.code).toBe("validation_failed");
    expect(item?.error).toMatchObject({
      reason: "too_large",
    });
    expect(prepare).not.toHaveBeenCalled();
    expect(requests).toHaveLength(0);
    expect(onItemFailed).toHaveBeenCalledWith(item, item?.error);
    // Fires even though nothing ever became active.
    expect(onBatchSettled).toHaveBeenCalledTimes(1);
    expect(onBatchSettled.mock.calls[0]?.[0]).toMatchObject({
      failed: 1,
      succeeded: 0,
    });
  });

  it("fails with prepare_failed when prepare throws or resolves with an Error", async () => {
    const boom = new Error("presign failed");
    const { store, requests } = setup({
      prepare: async (file) => {
        if (file.name === "throws.txt") {
          throw boom;
        }
        return new Error("returned");
      },
    });
    store.add(
      [
        makeFile("throws.txt"),
        makeFile("returns.txt"),
      ],
      ctx,
    );
    await flush();
    const [first, second] = store.getSnapshot().items;
    expect(first?.error).toBeInstanceOf(ItemPrepareError);
    expect(first?.error?.code).toBe("prepare_failed");
    expect(first?.error?.cause).toBe(boom);
    expect(second?.error).toBeInstanceOf(ItemPrepareError);
    expect(second?.error?.cause).toMatchObject({
      message: "returned",
    });
    expect(requests).toHaveLength(0);
  });

  it("passes context and helpers to prepare", async () => {
    const prepare = vi.fn(async () => new Error("stop"));
    const { store } = setup({
      prepare,
    });
    const [id] = store.add(
      [
        makeFile("a.txt"),
      ],
      ctx,
    );
    expect(prepare).toHaveBeenCalledWith(
      expect.any(File),
      ctx,
      expect.objectContaining({
        itemId: id,
        signal: expect.any(AbortSignal),
      }),
    );
  });

  it("fails with upload_failed carrying the core error", async () => {
    const { store, requests, onItemFailed } = setup();
    store.add(
      [
        makeFile("a.txt"),
      ],
      ctx,
    );
    await flush();
    requests[0]?.respond(403, "<Error>AccessDenied</Error>");
    await flush();
    const item = store.getSnapshot().items[0];
    expect(item?.state).toBe("failed");
    expect(item?.error).toBeInstanceOf(ItemUploadError);
    expect(item?.error?.code).toBe("upload_failed");
    expect(item?.error?.cause).toBeInstanceOf(HttpError);
    expect(onItemFailed).toHaveBeenCalledTimes(1);
  });

  it("runs finalize while processing and finishes in done", async () => {
    const gate = deferred<void>();
    const finalize = vi.fn(() => gate.promise);
    const { store, requests, onItemDone } = setup({
      finalize,
    });
    const [id] = store.add(
      [
        makeFile("a.txt"),
      ],
      ctx,
    );
    await flush();
    requests[0]?.succeed();
    await flush();
    const processing = store.getSnapshot().items[0];
    expect(processing?.state).toBe("processing");
    expect(processing?.percent).toBe(100);
    expect(finalize).toHaveBeenCalledWith(
      processing,
      expect.objectContaining({
        itemId: id,
      }),
    );
    expect(onItemDone).not.toHaveBeenCalled();

    gate.resolve();
    await flush();
    expect(store.getSnapshot().items[0]?.state).toBe("done");
    expect(onItemDone).toHaveBeenCalledTimes(1);
  });

  it("fails with finalize_failed when finalize throws", async () => {
    const cause = new Error("confirm failed");
    const { store, requests } = setup({
      finalize: async () => {
        throw cause;
      },
    });
    store.add(
      [
        makeFile("a.txt"),
      ],
      ctx,
    );
    await flush();
    requests[0]?.succeed();
    await flush();
    const item = store.getSnapshot().items[0];
    expect(item?.state).toBe("failed");
    expect(item?.error).toBeInstanceOf(ItemFinalizeError);
    expect(item?.error?.code).toBe("finalize_failed");
    expect(item?.error?.cause).toBe(cause);
  });

  it("never starts the upload when cancelled during prepare", async () => {
    const gate = deferred<{
      fileId: string;
      options: {
        url: string;
      };
    }>();
    let signal: AbortSignal | undefined;
    const { store, requests, onBatchSettled, onItemFailed } = setup({
      prepare: (_file, _context, helpers) => {
        signal = helpers.signal;
        return gate.promise;
      },
    });
    const [id] = store.add(
      [
        makeFile("a.txt"),
      ],
      ctx,
    );
    expect(store.getSnapshot().items[0]?.state).toBe("preparing");
    store.cancel(id as string);
    expect(signal?.aborted).toBe(true);
    expect(store.getSnapshot().items[0]?.state).toBe("cancelled");
    expect(store.getSnapshot().items[0]?.error).toBeInstanceOf(
      ItemCancelledError,
    );
    expect(onBatchSettled).toHaveBeenCalledTimes(1);
    expect(onBatchSettled.mock.calls[0]?.[0]).toMatchObject({
      cancelled: 1,
    });

    gate.resolve({
      fileId: "late",
      options: {
        url: "https://storage.test/late",
      },
    });
    await flush();
    expect(requests).toHaveLength(0);
    expect(store.getSnapshot().items[0]?.state).toBe("cancelled");
    expect(onItemFailed).not.toHaveBeenCalled();
    expect(onBatchSettled).toHaveBeenCalledTimes(1);
  });

  it("cancels one file mid-transfer without affecting the others", async () => {
    const { store, requests, stateOf, onBatchSettled } = setup();
    const [a, b] = store.add(
      [
        makeFile("a.txt"),
        makeFile("b.txt"),
      ],
      ctx,
    );
    await flush();
    store.cancel(a as string);
    await flush();
    expect(requests[0]?.aborted).toBe(true);
    expect(stateOf(a)).toBe("cancelled");
    expect(stateOf(b)).toBe("uploading");
    requests[1]?.succeed();
    await flush();
    expect(stateOf(b)).toBe("done");
    expect(onBatchSettled.mock.calls[0]?.[0]).toMatchObject({
      cancelled: 1,
      failed: 0,
      succeeded: 1,
    });
  });

  it("cancels during processing and ignores the late finalize result", async () => {
    const gate = deferred<void>();
    const { store, requests, onItemDone } = setup({
      finalize: () => gate.promise,
    });
    const [id] = store.add(
      [
        makeFile("a.txt"),
      ],
      ctx,
    );
    await flush();
    requests[0]?.succeed();
    await flush();
    store.cancel(id as string);
    gate.resolve();
    await flush();
    expect(store.getSnapshot().items[0]?.state).toBe("cancelled");
    expect(onItemDone).not.toHaveBeenCalled();
  });

  it("reports one batch summary with mixed outcomes", async () => {
    const { store, requests, onBatchSettled } = setup(
      {
        validate: (file) => (file.name.endsWith(".exe") ? "bad_type" : null),
      },
      3,
    );
    store.add(
      [
        makeFile("ok.txt"),
        makeFile("bad.exe"),
        makeFile("denied.txt"),
        makeFile("cancel.txt"),
      ],
      ctx,
    );
    await flush();
    expect(onBatchSettled).not.toHaveBeenCalled();
    expect(requests).toHaveLength(3);
    requests[0]?.succeed();
    requests[1]?.respond(403);
    const cancelId = store
      .getSnapshot()
      .items.find((item) => item.name === "cancel.txt")?.id;
    store.cancel(cancelId as string);
    await flush();

    expect(onBatchSettled).toHaveBeenCalledTimes(1);
    const summary = onBatchSettled.mock.calls[0]?.[0];
    expect(summary).toMatchObject({
      cancelled: 1,
      failed: 2,
      succeeded: 1,
    });
    expect(summary?.items).toHaveLength(4);
  });

  it("treats a later add as a new batch", async () => {
    const { store, requests, onBatchSettled } = setup();
    store.add(
      [
        makeFile("a.txt"),
      ],
      ctx,
    );
    await flush();
    requests[0]?.succeed();
    await flush();
    store.add(
      [
        makeFile("b.txt"),
      ],
      ctx,
    );
    await flush();
    requests[1]?.respond(500);
    await flush();
    expect(onBatchSettled).toHaveBeenCalledTimes(2);
    expect(onBatchSettled.mock.calls[1]?.[0]).toMatchObject({
      failed: 1,
      succeeded: 0,
    });
    expect(onBatchSettled.mock.calls[1]?.[0].items).toHaveLength(1);
    const [first, second] = store.getSnapshot().items;
    expect(first?.batchId).not.toBe(second?.batchId);
  });

  it("retries a failed item from prepare", async () => {
    let attempts = 0;
    const { store, requests, stateOf, onBatchSettled } = setup({
      prepare: async (file) => {
        attempts += 1;
        if (attempts === 1) {
          throw new Error("transient");
        }
        return {
          fileId: file.name,
          options: {
            url: "https://storage.test/x",
          },
        };
      },
    });
    const [id] = store.add(
      [
        makeFile("a.txt"),
      ],
      ctx,
    );
    await flush();
    expect(stateOf(id)).toBe("failed");

    store.retry(id as string);
    expect(stateOf(id)).toBe("preparing");
    expect(store.getSnapshot().items[0]?.error).toBeNull();
    await flush();
    requests[0]?.succeed();
    await flush();
    expect(stateOf(id)).toBe("done");
    expect(attempts).toBe(2);
    expect(onBatchSettled).toHaveBeenCalledTimes(2);
    expect(onBatchSettled.mock.calls[1]?.[0]).toMatchObject({
      failed: 0,
      succeeded: 1,
    });
  });

  it("ignores retry for items that aren't failed", async () => {
    const { store, requests } = setup();
    const [id] = store.add(
      [
        makeFile("a.txt"),
      ],
      ctx,
    );
    await flush();
    store.retry(id as string);
    await flush();
    expect(requests).toHaveLength(1);
  });

  it("removes items, cancelling active ones", async () => {
    const { store, requests } = setup();
    const [a, b] = store.add(
      [
        makeFile("a.txt"),
        makeFile("b.txt"),
      ],
      ctx,
    );
    await flush();
    store.remove(a as string);
    await flush();
    expect(requests[0]?.aborted).toBe(true);
    expect(store.getSnapshot().items.map((item) => item.id)).toEqual([
      b,
    ]);
    store.remove("missing");
  });

  it("clears finished items only, optionally filtered", async () => {
    const { store, requests, stateOf } = setup(
      {
        validate: (file) => (file.name === "bad.txt" ? "nope" : null),
      },
      3,
    );
    const [done, bad, active] = store.add(
      [
        makeFile("done.txt"),
        makeFile("bad.txt"),
        makeFile("active.txt"),
      ],
      ctx,
    );
    await flush();
    requests[0]?.succeed();
    await flush();
    expect(stateOf(done)).toBe("done");

    store.clear((item) => item.state === "failed");
    expect(store.getSnapshot().items.map((item) => item.id)).toEqual([
      done,
      active,
    ]);
    store.clear();
    expect(store.getSnapshot().items.map((item) => item.id)).toEqual([
      active,
    ]);
    expect(bad).toBeDefined();
  });

  it("removes done items after removeCompletedAfterMs", async () => {
    vi.useFakeTimers();
    const { store, requests } = setup({
      removeCompletedAfterMs: 3000,
    });
    store.add(
      [
        makeFile("a.txt"),
      ],
      ctx,
    );
    await flush();
    requests[0]?.succeed();
    await flush();
    expect(store.getSnapshot().items[0]?.state).toBe("done");
    vi.advanceTimersByTime(2999);
    expect(store.getSnapshot().items).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(store.getSnapshot().items).toHaveLength(0);
  });

  it("throttles progress notifications", async () => {
    vi.useFakeTimers();
    const { store, requests } = setup({
      progressThrottleMs: 100,
    });
    store.add(
      [
        makeFile("a.txt", 1000),
      ],
      ctx,
    );
    await flush();
    const listener = vi.fn();
    store.subscribe(listener);

    for (let loaded = 100; loaded <= 1000; loaded += 100) {
      requests[0]?.progress(loaded, 1000);
    }
    // Leading notification only; the rest is coalesced.
    expect(listener).toHaveBeenCalledTimes(1);
    expect(store.getSnapshot().items[0]?.percent).toBe(10);

    vi.advanceTimersByTime(100);
    expect(listener).toHaveBeenCalledTimes(2);
    expect(store.getSnapshot().items[0]).toMatchObject({
      percent: 100,
      uploadedBytes: 1000,
    });
  });

  it("exposes immutable snapshots that only change when something changes", async () => {
    const { store, requests } = setup();
    store.add(
      [
        makeFile("a.txt"),
        makeFile("b.txt"),
      ],
      ctx,
    );
    await flush();
    const before = store.getSnapshot();
    expect(store.getSnapshot()).toBe(before);
    expect(Object.isFrozen(before)).toBe(true);
    expect(Object.isFrozen(before.items)).toBe(true);
    expect(Object.isFrozen(before.items[0])).toBe(true);
    expect(() => {
      (before.items as unknown[]).push(1);
    }).toThrow();

    requests[0]?.succeed();
    await flush();
    const after = store.getSnapshot();
    expect(after).not.toBe(before);
    expect(after.items[0]).not.toBe(before.items[0]);
    expect(after.items[0]?.state).toBe("done");
    expect(before.items[0]?.state).toBe("uploading");
    // Untouched items keep their identity.
    expect(after.items[1]).toBe(before.items[1]);
  });

  it("pauses and resumes an uploading item", async () => {
    const { store, stateOf } = setup();
    const [id] = store.add(
      [
        makeFile("a.txt"),
      ],
      ctx,
    );
    await flush();
    store.pause(id as string);
    expect(stateOf(id)).toBe("paused");
    store.resume(id as string);
    expect(stateOf(id)).toBe("uploading");
  });

  it("cancelAll cancels every active item", async () => {
    const { store, requests, onBatchSettled } = setup();
    store.add(
      [
        makeFile("a.txt"),
        makeFile("b.txt"),
        makeFile("c.txt"),
      ],
      ctx,
    );
    await flush();
    store.cancelAll();
    await flush();
    expect(store.getSnapshot().items.map((item) => item.state)).toEqual([
      "cancelled",
      "cancelled",
      "cancelled",
    ]);
    expect(requests.every((request) => request.aborted)).toBe(true);
    expect(onBatchSettled).toHaveBeenCalledTimes(1);
    expect(onBatchSettled.mock.calls[0]?.[0]).toMatchObject({
      cancelled: 3,
    });
  });

  it("destroy cancels everything and refuses new work", async () => {
    const { store, requests, onBatchSettled } = setup();
    store.add(
      [
        makeFile("a.txt"),
      ],
      ctx,
    );
    await flush();
    const listener = vi.fn();
    store.subscribe(listener);
    store.destroy();
    await flush();
    expect(requests[0]?.aborted).toBe(true);
    expect(store.destroyed).toBe(true);
    expect(store.getSnapshot().items[0]?.state).toBe("cancelled");
    expect(onBatchSettled).not.toHaveBeenCalled();
    listener.mockClear();
    expect(() =>
      store.add(
        [
          makeFile("b.txt"),
        ],
        ctx,
      ),
    ).toThrow(UploadStoreDestroyedError);
    store.cancelAll();
    expect(listener).not.toHaveBeenCalled();
    store.destroy();
  });

  it("emits store events to on() subscribers and isolates throwing callbacks", async () => {
    const { store, requests } = setup({
      onItemDone: () => {
        throw new Error("consumer bug");
      },
    });
    const done = vi.fn();
    const settled = vi.fn();
    const offDone = store.on("itemDone", done);
    store.on("batchSettled", settled);
    store.add(
      [
        makeFile("a.txt"),
        makeFile("b.txt"),
      ],
      ctx,
    );
    await flush();
    requests[0]?.succeed();
    await flush();
    offDone();
    requests[1]?.succeed();
    await flush();
    expect(done).toHaveBeenCalledTimes(1);
    expect(settled).toHaveBeenCalledTimes(1);
    expect(store.getSnapshot().items.map((item) => item.state)).toEqual([
      "done",
      "done",
    ]);
  });

  it("accepts a FileList-like input and ignores an empty one", () => {
    const { store } = setup();
    expect(store.add([], ctx)).toEqual([]);
    expect(store.getSnapshot().items).toHaveLength(0);
  });
});
