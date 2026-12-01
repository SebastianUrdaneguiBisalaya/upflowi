/**
 * Raw file bytes, in any of the shapes core accepts from an `UploadSource` and hands to a
 * `StorageProvider` for a part. Never a `FormData`: form encoding is a request-level concern core
 * applies itself (see {@link TransportRequestBody}).
 */
export type UploadBody = string | ArrayBuffer | ArrayBufferView | Blob;

/**
 * The body accepted by a {@link UploadTransport} request.
 *
 * `FormData` is only ever sent by core for a single-request upload that sets
 * `UploadOptions.fields` (e.g. an S3 presigned POST). A transport must pass it through
 * untouched and must not set `Content-Type` itself, so the runtime can add the multipart boundary.
 */
export type TransportRequestBody = UploadBody | FormData;

/** A single progress tick reported by a transport while a request is in flight. */
export type TransportProgressEvent = {
  readonly loadedBytes: number;
  readonly totalBytes: number;
};

/** An HTTP method a transport must support. */
export type TransportMethod = "GET" | "PUT" | "POST" | "DELETE";

/** Describes a single HTTP request a transport must perform. */
export type TransportRequest = {
  readonly url: string;
  readonly method: TransportMethod;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: TransportRequestBody;
  readonly signal?: AbortSignal;
  readonly onProgress?: (event: TransportProgressEvent) => void;
};

/** The result of a completed {@link UploadTransport.send} call. */
export type TransportResponse = {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
};

/**
 * How bytes physically move over HTTP. Has no concept of "multipart" or a specific storage
 * provider — it only knows how to perform one request and report its progress/result. Core ships
 * no implementation: `@upflowi/transport-xhr` and `@upflowi/transport-fetch` provide concrete
 * transports implementing this interface.
 */
export type UploadTransport = {
  send(request: TransportRequest): Promise<TransportResponse>;
};
