import type { ChecksumComputer } from "./checksum.js";
import type { ChunkRange } from "./chunking.js";
import { iterateChunks } from "./chunking.js";
import {
  AbortError,
  HttpError,
  toUploadError,
  type UploadError,
  UploadValidationError,
} from "./errors.js";
import {
  createEventEmitter,
  type EventListener,
  type EventUnsubscribe,
  type UploadEventMap,
} from "./events.js";
import { createProgressTracker } from "./progress.js";
import type {
  ProviderPartResult,
  StorageProvider,
  StorageProviderContext,
} from "./provider.js";
import { delay, evaluateRetry, type RetryConfig } from "./retry.js";
import type { Scheduler } from "./scheduler.js";
import { assertTransition, type UploadStatus } from "./state-machine.js";
import type { StoredUploadRecord, UploadStore } from "./store.js";
import type { UploadBody, UploadTransport } from "./transport.js";

/** A provider- and transport-agnostic byte source for a single file. */
export type UploadSource = {
  readonly fileId: string;
  /** Total size in bytes. */
  readonly size: number;
  /** Reads the bytes for one range without requiring the whole file to be held in memory. */
  read(range: ChunkRange): Promise<UploadBody>;
};

/** Per-upload overrides. Anything omitted here falls back to the {@link Uploader}'s configuration. */
export type UploadOptions = {
  /** Used instead of the uploader-level transport when this file is transferred as a single request. */
  transport?: UploadTransport;
  /** Used instead of the uploader-level provider when this file is transferred via multipart. */
  provider?: StorageProvider;
  /** Destination URL for a single-request (non-multipart) transfer. Required when no `provider` applies. */
  url?: string;
  /**
   * HTTP method for a single-request (non-multipart) transfer. Defaults to `"POST"` when
   * {@link UploadOptions.fields} is set and to `"PUT"` otherwise. Ignored when a `provider` applies.
   */
  method?: "PUT" | "POST";
  /**
   * Form fields for a single-request upload sent as `multipart/form-data` — e.g. the signed
   * `fields` an S3 presigned POST (`createPresignedPost`) returns. When set, the file is sent as a
   * `FormData` body with every field appended first, in insertion order, and the file appended
   * last (S3 ignores anything after the file field). Requires `method` to be `"POST"` (the
   * default when `fields` is set). Ignored when a `provider` applies.
   *
   * Retrying with the same fields is valid while the signed policy has not expired; a `403`
   * (e.g. `EntityTooLarge`, `AccessDenied`) fails with a non-retryable {@link HttpError} whose
   * `body` holds the provider's error document.
   *
   * @example
   * ```ts
   * uploader.add({
   *   source: { fileId: file.name, size: file.size, read: async () => file },
   *   options: { url: presigned.url, fields: presigned.fields },
   * });
   * ```
   */
  fields?: Readonly<Record<string, string>>;
  /** Name of the form field holding the file when {@link UploadOptions.fields} is set. Defaults to `"file"`. */
  fileFieldName?: string;
  /** Higher values are scheduled before lower ones. Defaults to 0. */
  priority?: number;
  signal?: AbortSignal;
  /** Overrides the uploader-level chunk size for this file's multipart transfer. */
  chunkSize?: number;
  /** Used instead of the uploader-level store to persist/resume multipart progress for this file. */
  store?: UploadStore;
  metadata?: Readonly<Record<string, string>>;
  /**
   * Used instead of the uploader-level checksum computer for this file's multipart transfer.
   * See {@link UploaderConfig.checksum} for what it's for and how a provider uses it.
   */
  checksum?: ChecksumComputer;
};

/** The outcome of a successfully completed upload. */
export type UploadResult = {
  readonly fileId: string;
  readonly totalBytes: number;
  readonly location?: string;
  readonly etag?: string;
};

/** Dependencies a {@link Uploader} injects into every {@link Upload} it creates. */
export type UploadDependencies = {
  retryConfig: RetryConfig;
  chunkSize: number;
  chunkScheduler: Scheduler;
  transport?: UploadTransport;
  provider?: StorageProvider;
  store?: UploadStore;
  checksum?: ChecksumComputer;
};

/** The public per-file handle returned by {@link Uploader.add}. */
export type Upload = {
  readonly fileId: string;
  readonly status: UploadStatus;
  pause(): void;
  resume(): void;
  cancel(): void;
  on<TEvent extends keyof UploadEventMap>(
    event: TEvent,
    listener: EventListener<UploadEventMap[TEvent]>,
  ): EventUnsubscribe;
};

/** {@link Upload} plus the internal `execute` entry point a {@link Uploader} drives through its scheduler. */
export type UploadHandle = Upload & {
  execute(): Promise<UploadResult>;
};

function toError(caught: unknown): Error {
  return caught instanceof Error ? caught : new Error(String(caught));
}

const DEFAULT_FILE_FIELD_NAME = "file";

/**
 * Builds the `multipart/form-data` body for a form upload: every field first, in insertion order,
 * then the file last under `fileFieldName`.
 */
function buildFormBody(
  fields: Readonly<Record<string, string>>,
  fileFieldName: string,
  body: UploadBody,
  fileId: string,
): FormData {
  if (typeof FormData === "undefined") {
    throw new UploadValidationError(
      "`fields` requires a global `FormData` implementation, which this runtime does not provide.",
      {
        fileId,
      },
    );
  }
  const form = new FormData();
  for (const [name, value] of Object.entries(fields)) {
    form.append(name, value);
  }

  let file: Blob;
  if (body instanceof Blob) {
    file = body;
  } else if (typeof body === "string" || body instanceof ArrayBuffer) {
    file = new Blob([
      body,
    ]);
  } else {
    // Copy into a plain-`ArrayBuffer`-backed view: `BlobPart` rejects `SharedArrayBuffer` views.
    const bytes = new Uint8Array(body.byteLength);
    bytes.set(new Uint8Array(body.buffer, body.byteOffset, body.byteLength));
    file = new Blob([
      bytes,
    ]);
  }
  const fileName =
    "name" in file && typeof file.name === "string" && file.name !== ""
      ? file.name
      : fileId;
  form.append(fileFieldName, file, fileName);
  return form;
}

/** Creates a single-file {@link UploadHandle}, wiring `source`/`options` against `dependencies`. */
export function createUpload(
  source: UploadSource,
  options: UploadOptions,
  dependencies: UploadDependencies,
): UploadHandle {
  const transport = options.transport ?? dependencies.transport;
  const provider = options.provider ?? dependencies.provider;
  const chunkSize = options.chunkSize ?? dependencies.chunkSize;
  const store = options.store ?? dependencies.store;
  const checksum = options.checksum ?? dependencies.checksum;
  const retryConfig = dependencies.retryConfig;

  const emitter = createEventEmitter<UploadEventMap>();
  const progress = createProgressTracker();
  const controller = new AbortController();
  const externalSignal = options.signal;

  let status: UploadStatus = "queued";
  let pauseGate: Promise<void> | undefined;
  let releasePauseGate: (() => void) | undefined;

  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort();
    } else {
      externalSignal.addEventListener("abort", () => controller.abort(), {
        once: true,
      });
    }
  }

  function setStatus(next: UploadStatus): void {
    assertTransition(status, next, source.fileId);
    status = next;
  }

  function waitIfPaused(): Promise<void> {
    return pauseGate ?? Promise.resolve();
  }

  function assertNotAborted(partNumber?: number): void {
    if (controller.signal.aborted) {
      throw new AbortError(
        undefined,
        partNumber !== undefined
          ? {
              fileId: source.fileId,
              partNumber,
            }
          : {
              fileId: source.fileId,
            },
      );
    }
  }

  async function withRetry<TResult>(
    attempt: (attemptNumber: number) => Promise<TResult>,
  ): Promise<TResult> {
    let attemptNumber = 0;
    for (;;) {
      attemptNumber += 1;
      try {
        return await attempt(attemptNumber);
      } catch (caught) {
        const error = toUploadError(toError(caught));
        const decision = evaluateRetry(retryConfig, error, attemptNumber);
        if (!decision.shouldRetry) {
          throw error;
        }
        emitter.emit("retry", {
          attempt: attemptNumber,
          error,
          fileId: source.fileId,
        });
        await delay(decision.delayMs, controller.signal);
      }
    }
  }

  async function executeSimple(
    activeTransport: UploadTransport,
    url: string,
  ): Promise<UploadResult> {
    const whole: ChunkRange = {
      end: source.size,
      partNumber: 1,
      size: source.size,
      start: 0,
    };
    const { fields } = options;
    const method = options.method ?? (fields !== undefined ? "POST" : "PUT");
    if (fields !== undefined && method !== "POST") {
      throw new UploadValidationError(
        '`fields` can only be sent with `method: "POST"`.',
        {
          fileId: source.fileId,
        },
      );
    }

    const fileBody = await source.read(whole);
    const body =
      fields !== undefined
        ? buildFormBody(
            fields,
            options.fileFieldName ?? DEFAULT_FILE_FIELD_NAME,
            fileBody,
            source.fileId,
          )
        : fileBody;

    await withRetry(async () => {
      await waitIfPaused();
      assertNotAborted();
      const response = await activeTransport.send({
        body,
        method,
        onProgress: (event) => {
          // A form body also carries the fields and multipart boundaries, so the transport's
          // byte counts exceed the file's size: report progress relative to the file instead.
          const loadedBytes =
            fields === undefined
              ? event.loadedBytes
              : event.totalBytes > 0
                ? Math.min(
                    source.size,
                    Math.round(
                      (event.loadedBytes / event.totalBytes) * source.size,
                    ),
                  )
                : 0;
          const totalBytes =
            fields === undefined ? event.totalBytes : source.size;
          const fileProgress = progress.update(
            source.fileId,
            loadedBytes,
            totalBytes,
          );
          emitter.emit("progress", fileProgress);
        },
        signal: controller.signal,
        url,
      });

      // Checked inside the retry loop so a transient 5xx/429 is retried, while a permanent status
      // (e.g. a presigned POST's 403 `EntityTooLarge`/`AccessDenied`) fails immediately.
      if (response.status < 200 || response.status >= 300) {
        throw new HttpError(
          response.status,
          `Upload request failed with status ${response.status}.`,
          {
            ...(response.body !== ""
              ? {
                  body: response.body,
                }
              : {}),
            fileId: source.fileId,
          },
        );
      }
      return response;
    });

    progress.update(source.fileId, source.size, source.size);
    return {
      fileId: source.fileId,
      totalBytes: source.size,
    };
  }

  async function executeMultipart(
    activeProvider: StorageProvider,
    activeTransport: UploadTransport | undefined,
  ): Promise<UploadResult> {
    const context: StorageProviderContext = {
      fileId: source.fileId,
      ...(activeTransport
        ? {
            transport: activeTransport,
          }
        : {}),
      ...(checksum
        ? {
            checksum,
          }
        : {}),
      signal: controller.signal,
    };

    const completedParts: ProviderPartResult[] = [];
    let loadedBytes = 0;

    const storedRecord = store ? await store.get(source.fileId) : undefined;
    const uploadIdFromStore = storedRecord?.providerUploadId;
    const resumeState =
      uploadIdFromStore !== undefined
        ? await withRetry(() =>
            activeProvider.resume(source.fileId, uploadIdFromStore, context),
          )
        : undefined;

    let providerUploadId: string;
    if (resumeState) {
      providerUploadId = resumeState.providerUploadId;
      completedParts.push(...resumeState.completedParts);
      loadedBytes = completedParts.reduce(
        (sum, part) => sum + part.sizeBytes,
        0,
      );
    } else {
      providerUploadId = (
        await withRetry(() => activeProvider.create(source.fileId, context))
      ).providerUploadId;
    }

    const completedPartNumbers = new Set(
      completedParts.map((part) => part.partNumber),
    );

    async function persistProgress(): Promise<void> {
      if (!store) {
        return;
      }
      const record: StoredUploadRecord = {
        completedPartNumbers: completedParts.map((part) => part.partNumber),
        fileId: source.fileId,
        providerUploadId,
        status: "uploading",
        totalBytes: source.size,
        updatedAt: Date.now(),
        uploadedBytes: loadedBytes,
      };
      await store.set(source.fileId, record);
    }

    if (completedParts.length > 0) {
      const fileProgress = progress.update(
        source.fileId,
        loadedBytes,
        source.size,
      );
      emitter.emit("progress", fileProgress);
      await persistProgress();
    }

    const chunkTasks: Array<Promise<void>> = [];
    for (const range of iterateChunks(source.size, chunkSize)) {
      if (completedPartNumbers.has(range.partNumber)) {
        continue;
      }
      const task = dependencies.chunkScheduler.schedule(async () => {
        await waitIfPaused();
        assertNotAborted(range.partNumber);
        try {
          const body = await source.read(range);
          const part = await withRetry(() =>
            activeProvider.uploadPart(providerUploadId, range, body, context),
          );
          completedParts.push(part);
          loadedBytes += part.sizeBytes;
          const fileProgress = progress.update(
            source.fileId,
            loadedBytes,
            source.size,
          );
          emitter.emit("progress", fileProgress);
          await persistProgress();
        } catch (caught) {
          // Once a part exhausts its retries, stop scheduling further parts for this file instead
          // of wasting work uploading parts that will be discarded when the whole transfer fails.
          controller.abort();
          throw caught;
        }
      });
      chunkTasks.push(task);
    }
    await Promise.all(chunkTasks);

    completedParts.sort((left, right) => left.partNumber - right.partNumber);

    const completeResult = await withRetry(() =>
      activeProvider.complete(providerUploadId, completedParts, context),
    );

    if (store) {
      await store.delete(source.fileId);
    }

    return {
      fileId: source.fileId,
      totalBytes: source.size,
      ...(completeResult.location !== undefined
        ? {
            location: completeResult.location,
          }
        : {}),
      ...(completeResult.etag !== undefined
        ? {
            etag: completeResult.etag,
          }
        : {}),
    };
  }

  async function execute(): Promise<UploadResult> {
    try {
      setStatus("uploading");
      emitter.emit("started", {
        fileId: source.fileId,
      });

      let result: UploadResult;
      if (provider) {
        result = await executeMultipart(provider, transport);
      } else if (transport) {
        if (options.url === undefined) {
          throw new UploadValidationError(
            "A `url` is required in UploadOptions when no `provider` is configured.",
            {
              fileId: source.fileId,
            },
          );
        }
        result = await executeSimple(transport, options.url);
      } else {
        throw new UploadValidationError(
          "Either a `provider` or a `transport` must be configured to start an upload.",
          {
            fileId: source.fileId,
          },
        );
      }

      setStatus("completed");
      emitter.emit("completed", {
        fileId: source.fileId,
        result,
      });
      return result;
    } catch (caught) {
      const error: UploadError = toUploadError(toError(caught));
      if (error instanceof AbortError) {
        if (store) {
          await store.delete(source.fileId);
        }
        setStatus("cancelled");
        emitter.emit("cancelled", {
          fileId: source.fileId,
        });
      } else {
        setStatus("failed");
        emitter.emit("failed", {
          error,
          fileId: source.fileId,
        });
      }
      throw error;
    }
  }

  function pause(): void {
    if (status !== "uploading") {
      return;
    }
    setStatus("paused");
    pauseGate = new Promise((resolve) => {
      releasePauseGate = resolve;
    });
    emitter.emit("paused", {
      fileId: source.fileId,
    });
  }

  function resume(): void {
    if (status !== "paused") {
      return;
    }
    setStatus("uploading");
    releasePauseGate?.();
    pauseGate = undefined;
    releasePauseGate = undefined;
    emitter.emit("resumed", {
      fileId: source.fileId,
    });
  }

  function cancel(): void {
    if (status === "completed" || status === "cancelled") {
      return;
    }
    controller.abort();
    releasePauseGate?.();
    if (status === "queued") {
      setStatus("cancelled");
      emitter.emit("cancelled", {
        fileId: source.fileId,
      });
    }
  }

  return {
    cancel,
    execute,
    get fileId() {
      return source.fileId;
    },
    on: emitter.on,
    pause,
    resume,
    get status() {
      return status;
    },
  };
}
