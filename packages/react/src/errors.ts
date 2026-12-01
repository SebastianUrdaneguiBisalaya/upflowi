/**
 * Machine-readable reason an {@link UploadItem} ended in `failed` or `cancelled`. Use it to pick
 * your own user-facing message (or i18n key): this package never renders text.
 *
 * - `validation_failed` — `validate` rejected the file; nothing was sent.
 * - `prepare_failed` — `prepare` threw (or resolved with an `Error`).
 * - `duplicate_file_id` — `prepare` returned a `fileId` another upload in flight is still using.
 * - `upload_failed` — the transfer itself failed (`cause` is the core `UploadError`).
 * - `finalize_failed` — the bytes were transferred but `finalize` threw.
 * - `cancelled` — the item was cancelled by `cancel`, `remove`, `cancelAll` or `destroy`.
 */
export type UploadItemErrorCode =
  | "validation_failed"
  | "prepare_failed"
  | "duplicate_file_id"
  | "upload_failed"
  | "finalize_failed"
  | "cancelled";

/** Options shared by every {@link UploadItemError} subclass. */
export type UploadItemErrorOptions = {
  /** The original error, when there is one (what `prepare`/`finalize` threw, the core `UploadError`, ...). */
  cause?: unknown;
};

/**
 * Base class of every error attached to an {@link UploadItem}. Never thrown directly by the
 * store: narrow with `instanceof` against a subclass, or switch on {@link UploadItemError.code}.
 *
 * Errors are the only `class` usage in this package, as in `@upflowi/core`: `instanceof` and
 * native stack traces require it.
 *
 * @example
 * ```ts
 * if (item.error?.code === "validation_failed") {
 *   showMessage(t(`upload.${item.error.reason}`));
 * }
 * ```
 */
export class UploadItemError extends Error {
  /** Machine-readable reason. */
  readonly code: UploadItemErrorCode;

  constructor(
    code: UploadItemErrorCode,
    message: string,
    options: UploadItemErrorOptions = {},
  ) {
    super(
      message,
      options.cause !== undefined
        ? {
            cause: options.cause,
          }
        : undefined,
    );
    this.name = new.target.name;
    this.code = code;
  }
}

/** `validate` returned a non-null value. {@link ItemValidationError.reason} holds that value verbatim. */
export class ItemValidationError extends UploadItemError {
  /** The code or message `validate` returned, e.g. `"too_large"`. */
  readonly reason: string;

  constructor(reason: string) {
    super("validation_failed", `File failed validation: ${reason}`);
    this.reason = reason;
  }
}

/** `prepare` threw or resolved with an `Error`; the original error is in `cause`. */
export class ItemPrepareError extends UploadItemError {
  constructor(options: UploadItemErrorOptions = {}) {
    super("prepare_failed", "Preparing the upload failed.", options);
  }
}

/**
 * `prepare` returned a `fileId` that another upload in flight is still using, so the file was never
 * handed to core. A bug in `prepare` rather than a network failure: return ids unique among the
 * uploads in flight (e.g. a fresh asset id or object key per file).
 */
export class ItemDuplicateFileIdError extends UploadItemError {
  /** The duplicated core `fileId`. */
  readonly fileId: string;

  constructor(fileId: string, options: UploadItemErrorOptions = {}) {
    super(
      "duplicate_file_id",
      `Another upload with fileId "${fileId}" is still in flight.`,
      options,
    );
    this.fileId = fileId;
  }
}

/** The transfer failed in `@upflowi/core`; the core `UploadError` is in `cause`. */
export class ItemUploadError extends UploadItemError {
  constructor(options: UploadItemErrorOptions = {}) {
    super("upload_failed", "The upload failed.", options);
  }
}

/** `finalize` threw after the bytes were transferred; the original error is in `cause`. */
export class ItemFinalizeError extends UploadItemError {
  constructor(options: UploadItemErrorOptions = {}) {
    super("finalize_failed", "Finalizing the upload failed.", options);
  }
}

/** The item was cancelled before it finished. */
export class ItemCancelledError extends UploadItemError {
  constructor() {
    super("cancelled", "The upload was cancelled.");
  }
}

/** Thrown by `add` and `retry` once the store's `destroy()` has been called. */
export class UploadStoreDestroyedError extends Error {
  constructor() {
    super("This upload store was destroyed and can no longer accept work.");
    this.name = new.target.name;
  }
}
