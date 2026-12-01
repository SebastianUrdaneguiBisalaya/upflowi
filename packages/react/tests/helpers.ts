import {
  AbortError,
  type TransportRequest,
  type TransportResponse,
  type UploadTransport,
} from "@upflowi/core";

/** One request captured by {@link createFakeTransport}, driven by hand from a test. */
export type FakeRequest = {
  readonly request: TransportRequest;
  aborted: boolean;
  settled: boolean;
  progress(loadedBytes: number, totalBytes: number): void;
  succeed(status?: number): void;
  respond(status: number, body?: string): void;
  error(error: Error): void;
};

/** A network-free transport: every `send` stays pending until the test settles it. */
export function createFakeTransport(): {
  transport: UploadTransport;
  requests: FakeRequest[];
} {
  const requests: FakeRequest[] = [];
  const transport: UploadTransport = {
    send(request) {
      return new Promise<TransportResponse>((resolve, reject) => {
        const fake: FakeRequest = {
          aborted: false,
          error(error) {
            fake.settled = true;
            reject(error);
          },
          progress(loadedBytes, totalBytes) {
            request.onProgress?.({
              loadedBytes,
              totalBytes,
            });
          },
          request,
          respond(status, body = "") {
            fake.settled = true;
            resolve({
              body,
              headers: {},
              status,
            });
          },
          settled: false,
          succeed(status = 200) {
            fake.respond(status);
          },
        };
        request.signal?.addEventListener(
          "abort",
          () => {
            fake.aborted = true;
            fake.settled = true;
            reject(new AbortError());
          },
          {
            once: true,
          },
        );
        requests.push(fake);
      });
    },
  };
  return {
    requests,
    transport,
  };
}

/** Lets pending promise callbacks (prepare, core scheduling, finalize) run. */
export async function flush(rounds = 20): Promise<void> {
  for (let index = 0; index < rounds; index += 1) {
    await Promise.resolve();
  }
}

/** A promise you resolve/reject from outside. */
export function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return {
    promise,
    reject,
    resolve,
  };
}

export function makeFile(name: string, size = 100, type = "text/plain"): File {
  return new File(
    [
      "x".repeat(size),
    ],
    name,
    {
      type,
    },
  );
}
