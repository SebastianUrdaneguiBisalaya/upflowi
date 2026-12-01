# @upflowi/core

## 0.3.0

### Minor Changes

- ac89547: Support single-request form uploads (`multipart/form-data` POST with signed fields), e.g. an S3 presigned POST from `createPresignedPost`.
  
  - `@upflowi/core`: `UploadOptions` gains optional `method` (`"PUT" | "POST"`), `fields`, and `fileFieldName`. With `fields`, core sends a `FormData` with every field first, in order, and the file last (under `"file"` by default) via `POST`. Without `fields`, uploads stay a raw-body `PUT` (or a raw-body `POST` with `method: "POST"`). `TransportRequestBody` now includes `FormData`; the new `UploadBody` type (raw bytes, no `FormData`) is what `UploadSource.read` returns and `StorageProvider.uploadPart` receives, so custom sources and providers are unaffected. `HttpError` now carries the response `body` (exported `HttpErrorOptions`). **Behavior change: single-request uploads now retry `5xx` and `429` responses according to `RetryConfig`** (previously any non-2xx failed immediately). Every other `4xx` — e.g. a presigned POST's `403` for an expired policy or `EntityTooLarge` — still fails immediately, without retrying. Each retry re-sends the full body; cancelling stops further retries, and pausing holds them until `resume()`. If your endpoint is not idempotent (e.g. a `POST` to your own backend that creates a new record per request and may answer `5xx` after creating it), disable these retries with `retry: { maxAttempts: 1 }` or a custom `shouldRetry`.
  - `@upflowi/transport-xhr` / `@upflowi/transport-fetch`: pass a `FormData` body through untouched and drop any `Content-Type` header for it, so the runtime sets the multipart boundary. XHR upload progress keeps working; fetch approximates the size of a `FormData` body.
  - Providers: type part bodies as `UploadBody`.

## 0.2.1

### Patch Changes

- 89b6707: Fix `Uploader` retaining every upload handle forever: a completed, failed, or cancelled upload's internal handle is now freed once it settles. This closes a memory leak in long-lived `Uploader` instances (e.g. a singleton used across an app's lifetime) and allows a `fileId` to be reused once its previous upload has reached a terminal status — previously `add()` would throw `UploadValidationError` for a `fileId` that had already completed, not just one still active. `Uploader.size` is unaffected and still reflects the total number of files ever registered.

## 0.2.0

### Minor Changes

- 3fa52ae: Add package READMEs for npm
