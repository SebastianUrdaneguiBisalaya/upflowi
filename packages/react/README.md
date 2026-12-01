# @upflowi/react

Headless React adapter for [upflowi](https://github.com/SebastianUrdaneguiBisalaya/upflowi). Start uploads from anywhere in your app and **keep them running while the user navigates** to other pages of an SPA or Next.js App Router app, for as long as the provider stays mounted.

There's no UI. The package renders nothing, ships no styles, text, i18n or toasts, and doesn't know about your routes or backend. Anything app-specific goes in through configuration and callbacks.

```bash
pnpm add @upflowi/react @upflowi/core @upflowi/transport-xhr
```

Peer dependencies: `react >= 18` and `@upflowi/core`.

## Concepts

- **The store** (`createUploadStore`) is a plain object that doesn't depend on React. It owns a core `Uploader` and the list of items. Create it at module level so it outlives any component. The core uploader is only created on the first `add`, never on import, so the store is safe to create during SSR.
- **The pipeline**: each file goes `validate` → `prepare` → transfer (core, with your transport/provider) → `finalize`. The `concurrency` from `config.uploader` limits how many files are between `prepare` and the end of their transfer. `prepare` runs only when a file gets a slot, so with 50 files and `concurrency: 3` your backend sees at most 3 presign calls at once, and each signed URL is used right away instead of expiring in a queue.
- **Items** are immutable snapshots. Every change produces a new item object and a new snapshot, and unchanged items keep their identity. This works with `useSyncExternalStore`, and selectors only re-render the components that need it.
- **The provider** puts a store in React context. Uploads don't belong to the component that started them. They stop only on `cancel`, `remove`, `cancelAll`, `destroy`, or when the provider unmounts.

```
add() ─▶ queued ─▶ preparing ─▶ uploading ⇄ paused ─▶ processing ─▶ done
           │          │            │                     │
           └──────────┴────────────┴─────────────────────┴──▶ failed | cancelled
```

| State        | Meaning                                                                 |
| ------------ | ----------------------------------------------------------------------- |
| `queued`     | Waiting for one of the `concurrency` slots.                             |
| `preparing`  | Has a slot; `prepare` is running (e.g. requesting a presigned URL).     |
| `uploading`  | Bytes are moving.                                                       |
| `paused`     | Paused with `pause(id)`.                                                |
| `processing` | The transfer completed; `finalize` is running.                          |
| `done`       | Finished.                                                               |
| `failed`     | See `item.error.code`.                                                  |
| `cancelled`  | Cancelled, removed, or the store was destroyed / the provider unmounted. |

## Next.js App Router example

**1. The store**: a client module, created once at module level.

```tsx
// app/uploads-store.ts
"use client";
import { createUploadStore } from "@upflowi/react";
import { createXhrTransport } from "@upflowi/transport-xhr";

const MAX_BYTES = 50 * 1024 * 1024;

export const uploads = createUploadStore<{ workspaceId: string }, { assetId: string }>({
  uploader: { concurrency: 3, transport: createXhrTransport() },
  validate: (file) => (file.size > MAX_BYTES ? "too_large" : null),
  prepare: async (file, { workspaceId }, { signal }) => {
    // Your backend signs an S3 presigned POST (or a PUT URL) and never sees the bytes.
    const res = await fetch(`/api/workspaces/${workspaceId}/uploads`, {
      method: "POST",
      body: JSON.stringify({ name: file.name, type: file.type, size: file.size }),
      signal,
    }).then((r) => r.json());
    return {
      fileId: res.assetId,
      options: { url: res.url, fields: res.fields },
      meta: { assetId: res.assetId },
    };
  },
  finalize: async (item, { signal }) => {
    await fetch(`/api/assets/${item.meta!.assetId}/confirm`, { method: "POST", signal });
  },
  removeCompletedAfterMs: 3000,
});
```

**2. The provider**, in a persistent layout. Layouts stay mounted across navigations, so the uploads keep going.

```tsx
// app/providers.tsx
"use client";
import { UploadProvider, useWarnBeforeUnload } from "@upflowi/react";
import { uploads } from "./uploads-store";

function UnloadGuard() {
  useWarnBeforeUnload(); // closing or reloading the tab does stop uploads
  return null;
}

export function Providers({ children }: { children: React.ReactNode }) {
  return (
    <UploadProvider store={uploads}>
      <UnloadGuard />
      {children}
    </UploadProvider>
  );
}
```

```tsx
// app/layout.tsx (Server Component)
import { Providers } from "./providers";
import { UploadToasts } from "./upload-toasts";

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>
        <Providers>
          {children}
          <UploadToasts />
        </Providers>
      </body>
    </html>
  );
}
```

**3. An upload button on any page.** It can unmount (the user navigates away) while its uploads keep running.

```tsx
// app/workspaces/[id]/upload-button.tsx
"use client";
import { useUploadActions } from "@upflowi/react";

export function UploadButton({ workspaceId }: { workspaceId: string }) {
  const { add } = useUploadActions<{ workspaceId: string }>();
  return (
    <input
      type="file"
      multiple
      onChange={(e) => {
        if (e.target.files) add(e.target.files, { workspaceId });
        e.target.value = "";
      }}
    />
  );
}
```

**4. Toasts and progress in a separate component.**

```tsx
// app/upload-toasts.tsx
"use client";
import { useUploadEvents, useUploads, useUploadSummary } from "@upflowi/react";
import { toast } from "your-toast-library";

export function UploadToasts() {
  const failed = useUploads((s) => s.items.filter((i) => i.state === "failed"));
  const { active, percent } = useUploadSummary();

  useUploadEvents({
    onItemFailed: (item, error) => toast.error(`${item.name}: ${error.code}`),
    onBatchSettled: ({ succeeded, failed }) =>
      toast(`${succeeded} files uploaded${failed ? `, ${failed} failed` : ""}`),
  });

  return active > 0 ? <progress max={100} value={percent} /> : null;
}
```

You can also skip the module-level store and let the provider create one with `<UploadProvider config={...}>`. That store is created once and destroyed when the provider unmounts.

## API

### `createUploadStore<TContext, TMeta>(config)`

| Option                  | Description |
| ----------------------- | ----------- |
| `uploader`              | Core `UploaderConfig` (`concurrency`, `transport`, `provider`, `retry`, `store`, ...) or a function returning it. Used to create the core uploader lazily on the first `add`. Its `concurrency` (default 3) is the number of slots: a slot covers `prepare` and the transfer. |
| `validate?(file)`       | Sync check. Return `null` to accept, or a code/message to fail the item with `validation_failed` (the value is in `error.reason`). |
| `prepare(file, context, { signal, itemId })` | Async. Runs once the file gets a slot, right before its transfer. Resolve with `{ fileId, options, meta? }`: `options` are core `UploadOptions` (e.g. `{ url, fields }` for a presigned POST). **`fileId` must be unique among the uploads in flight**; a duplicate fails the item with `duplicate_file_id`. Throwing, or resolving with an `Error`, fails it with `prepare_failed`. If the item is cancelled meanwhile, `signal` aborts and the upload never starts. |
| `finalize?(item, { signal, itemId })` | Async. Runs after the transfer while the item is `processing`. Throwing fails it with `finalize_failed`. |
| `removeCompletedAfterMs?` | Removes `done` items automatically after this delay. |
| `progressThrottleMs?`   | Minimum time between progress notifications. Default `100`. |
| `onItemDone?(item)`     | An item reached `done`. |
| `onItemFailed?(item, error)` | An item reached `failed` (not called on cancellation). |
| `onBatchSettled?(summary)` | Nothing is active anymore. `summary = { succeeded, failed, cancelled, items }` counts only the items that settled since the store was last idle. Fires once per batch, even when every file failed validation or was cancelled. |

Exceptions thrown by callbacks are swallowed so they can't break the store.

The store returned (`UploadsStore`):

| Method | Description |
| ------ | ----------- |
| `add(files, context?)` | Adds a `File[]` or `FileList` and returns the new ids. Files added together share a `batchId`. `context` is required when `TContext` doesn't include `undefined`. |
| `cancel(id)` | Cancels an item in any active state, including `preparing` and `processing`. |
| `pause(id)` / `resume(id)` | Pause/resume an uploading item. Core pauses between chunks or attempts; a request already in flight finishes first. |
| `remove(id)` | Removes the item, cancelling it first if it's active. |
| `retry(id)` | Puts a `failed` item back in the queue. It re-runs `validate`, then `prepare` once a slot frees. |
| `clear(filter?)` | Removes finished items (`done`, `failed`, `cancelled`), optionally only the ones `filter` accepts. |
| `cancelAll()` | Cancels every active item. |
| `getSnapshot()` / `subscribe(listener)` | `useSyncExternalStore`-compatible. The snapshot is frozen and keeps its reference until something changes. |
| `on(event, listener)` | `"itemDone"`, `"itemFailed"` or `"batchSettled"`. Returns an unsubscribe function. |
| `destroy()` | Cancels everything and releases timers and listeners. Later `add`/`retry` calls throw `UploadStoreDestroyedError`. No callbacks fire during or after `destroy`. |

The name is `UploadsStore`, plural, to keep it apart from the core `UploadStore`. That one is the persistence interface for resume state, and you pass it in `config.uploader.store`.

### `UploadItem<TContext, TMeta>`

Every field is `readonly`: `id`, `file`, `name`, `size`, `type`, `state`, `percent` (0–100), `uploadedBytes`, `error` (`UploadItemError | null`), `context`, `meta` (from `prepare`, else `null`), `batchId` and `createdAt`.

### Errors

Every `item.error` is an `UploadItemError` with a machine-readable `code`. The original error, when there is one, is in `cause`.

| Class                 | `code`              | `cause` |
| --------------------- | ------------------- | ------- |
| `ItemValidationError` | `validation_failed` | — (`reason` holds what `validate` returned) |
| `ItemPrepareError`    | `prepare_failed`    | what `prepare` threw or returned |
| `ItemDuplicateFileIdError` | `duplicate_file_id` | — (`fileId` holds the repeated id); `prepare` returned an id another upload in flight still uses |
| `ItemUploadError`     | `upload_failed`     | the core `UploadError` (`HttpError`, `NetworkError`, `RetryExhaustedError`, ...) |
| `ItemFinalizeError`   | `finalize_failed`   | what `finalize` threw |
| `ItemCancelledError`  | `cancelled`         | — |

```ts
import { HttpError } from "@upflowi/core";
import { ItemUploadError } from "@upflowi/react";

if (item.error instanceof ItemUploadError && item.error.cause instanceof HttpError) {
  console.log(item.error.cause.status, item.error.cause.body);
}
```

### React

Everything below is a client module (`"use client"`), and nothing touches `window` or `document` on import.

| Export | Description |
| ------ | ----------- |
| `<UploadProvider store={store}>` | Provides an existing store. On unmount it calls `cancelAll()` (turn this off with `cancelOnUnmount={false}`), and the store stays usable. |
| `<UploadProvider config={config}>` | Creates a store once and `destroy()`s it on unmount. Safe under React StrictMode. |
| `useUploads(selector?, isEqual?)` | Reads the snapshot via `useSyncExternalStore`. With a selector, the component re-renders only when the selected value changes (default `shallowEqual`), so `s => s.items.filter(...)` is fine inline. |
| `useUploadActions()` | `{ add, cancel, remove, retry, clear, cancelAll, pause, resume }`. The references are stable, and calling it doesn't subscribe the component to updates. |
| `useUploadItem(id)` | One item, or `null` once it's removed. |
| `useUploadEvents({ onItemDone, onItemFailed, onBatchSettled })` | Subscribes from any component and unsubscribes on unmount. It always calls the latest handlers. |
| `useUploadSummary()` | `{ active, total, percent, uploadedBytes, totalBytes }`. `active`, the bytes and `percent` cover the active items; `total` counts every item in the store. |
| `useWarnBeforeUnload(enabled = true)` | Shows the browser's `beforeunload` prompt while uploads are active. |
| `useUploadStore()` | The raw store from context. |

The hooks take the same `<TContext, TMeta>` generics as the store, e.g. `useUploadActions<{ workspaceId: string }>()`.

Non-React helpers: `isActiveItem(item)`, `summarizeUploads(snapshot)`, `shallowEqual(a, b)`.

## Notes

- Client-side navigation doesn't interrupt uploads. Closing or reloading the tab does, which is what `useWarnBeforeUnload` is for. To resume large multipart uploads after a reload, configure a core `UploadStore` such as `@upflowi/store-indexeddb`.
- The store never creates object URLs. If you create one for a preview, revoke it yourself.
- A `paused` item keeps its slot. `finalize` runs after the slot is released, so it doesn't block the next file.
