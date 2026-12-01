import { act, cleanup, render, renderHook } from "@testing-library/react";
import { type ReactNode, StrictMode, useEffect, useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createUploadStore,
  UploadProvider,
  type UploadStoreConfig,
  type UploadsStore,
  useUploadActions,
  useUploadEvents,
  useUploadItem,
  useUploadStore,
  useUploadSummary,
  useUploads,
  useWarnBeforeUnload,
} from "../src/index.js";
import { createFakeTransport, flush, makeFile } from "./helpers.js";

function makeConfig(
  transport: ReturnType<typeof createFakeTransport>["transport"],
): UploadStoreConfig {
  return {
    prepare: async (file) => ({
      fileId: file.name,
      options: {
        url: `https://storage.test/${file.name}`,
      },
    }),
    progressThrottleMs: 0,
    uploader: {
      concurrency: 3,
      retry: {
        maxAttempts: 1,
      },
      transport,
    },
  };
}

function setup() {
  const fake = createFakeTransport();
  const store = createUploadStore(makeConfig(fake.transport));
  const wrapper = ({ children }: { children: ReactNode }) => (
    <UploadProvider store={store}>{children}</UploadProvider>
  );
  return {
    ...fake,
    store,
    wrapper,
  };
}

afterEach(() => {
  cleanup();
});

/** Adds a file once on mount — stands in for an upload button on a page. */
function UploadButtonPage({ file }: { file: File }) {
  const { add } = useUploadActions();
  useEffect(() => {
    add([
      file,
    ]);
  }, [
    add,
    file,
  ]);
  return null;
}

function App({
  store,
  showPage,
  file,
}: {
  store: UploadsStore;
  showPage: boolean;
  file: File;
}) {
  return (
    <UploadProvider store={store}>
      {showPage ? <UploadButtonPage file={file} /> : <p>another page</p>}
    </UploadProvider>
  );
}

describe("UploadProvider", () => {
  it("keeps uploading after the component that called add unmounts", async () => {
    const { store, requests } = createFakeTransportStore();
    const file = makeFile("a.txt");
    const view = render(
      <App
        file={file}
        showPage
        store={store}
      />,
    );
    await act(() => flush());
    expect(requests).toHaveLength(1);

    // "Navigate" away: the page that called add() unmounts, the provider stays.
    view.rerender(
      <App
        file={file}
        showPage={false}
        store={store}
      />,
    );
    await act(() => flush());
    expect(requests[0]?.aborted).toBe(false);
    expect(store.getSnapshot().items[0]?.state).toBe("uploading");

    await act(async () => {
      requests[0]?.succeed();
      await flush();
    });
    expect(store.getSnapshot().items[0]?.state).toBe("done");
  });

  it("cancels active uploads when the provider unmounts", async () => {
    const { store, requests } = createFakeTransportStore();
    const view = render(
      <App
        file={makeFile("a.txt")}
        showPage
        store={store}
      />,
    );
    await act(() => flush());
    view.unmount();
    await flush();
    expect(requests[0]?.aborted).toBe(true);
    expect(store.getSnapshot().items[0]?.state).toBe("cancelled");
    // An external store survives so it can be mounted again.
    expect(store.destroyed).toBe(false);
  });

  it("creates a store from config once and destroys it on unmount", async () => {
    const fake = createFakeTransport();
    let captured: UploadsStore | undefined;
    function Capture() {
      captured = useUploadStore();
      return null;
    }
    const config = makeConfig(fake.transport);
    const view = render(
      <StrictMode>
        <UploadProvider config={config}>
          <Capture />
        </UploadProvider>
      </StrictMode>,
    );
    const first = captured;
    view.rerender(
      <StrictMode>
        <UploadProvider config={config}>
          <Capture />
        </UploadProvider>
      </StrictMode>,
    );
    await flush();
    expect(captured).toBe(first);
    // StrictMode's dev-only unmount/remount must not destroy it.
    expect(captured?.destroyed).toBe(false);

    act(() => {
      captured?.add([
        makeFile("a.txt"),
      ]);
    });
    await act(() => flush());
    expect(fake.requests).toHaveLength(1);

    view.unmount();
    await flush();
    expect(captured?.destroyed).toBe(true);
    expect(fake.requests[0]?.aborted).toBe(true);
  });

  it("throws a helpful error outside a provider", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect(() => renderHook(() => useUploads())).toThrow(/UploadProvider/);
    vi.restoreAllMocks();
  });
});

function createFakeTransportStore() {
  const fake = createFakeTransport();
  return {
    ...fake,
    store: createUploadStore(makeConfig(fake.transport)),
  };
}

describe("hooks", () => {
  it("useUploads re-renders only when the selected value changes", async () => {
    const { store, requests, wrapper } = setup();
    let renders = 0;
    const { result } = renderHook(
      () => {
        renders += 1;
        return useUploads((s) => s.items.filter((i) => i.state === "done"));
      },
      {
        wrapper,
      },
    );
    expect(result.current).toEqual([]);

    await act(async () => {
      store.add([
        makeFile("a.txt"),
        makeFile("b.txt"),
      ]);
      await flush();
    });
    const rendersBefore = renders;
    // Progress on an uploading item changes the snapshot but not the selection.
    await act(async () => {
      requests[0]?.progress(50, 100);
      await flush();
    });
    expect(renders).toBe(rendersBefore);

    await act(async () => {
      requests[0]?.succeed();
      await flush();
    });
    expect(result.current.map((item) => item.name)).toEqual([
      "a.txt",
    ]);
    expect(renders).toBeGreaterThan(rendersBefore);
  });

  it("useUploads without a selector returns the snapshot", () => {
    const { store, wrapper } = setup();
    const { result } = renderHook(() => useUploads(), {
      wrapper,
    });
    expect(result.current).toBe(store.getSnapshot());
  });

  it("useUploadActions returns stable references", () => {
    const { wrapper } = setup();
    const { result, rerender } = renderHook(() => useUploadActions(), {
      wrapper,
    });
    const first = result.current;
    rerender();
    expect(result.current).toBe(first);
    expect(result.current.add).toBe(first.add);
  });

  it("useUploadItem tracks one item and returns null once removed", async () => {
    const { store, requests, wrapper } = setup();
    let id = "";
    act(() => {
      [id = ""] = store.add([
        makeFile("a.txt"),
      ]);
    });
    const { result } = renderHook(() => useUploadItem(id), {
      wrapper,
    });
    expect(result.current?.state).toBe("preparing");
    await act(() => flush());
    await act(async () => {
      requests[0]?.progress(40, 100);
      await flush();
    });
    expect(result.current?.percent).toBe(40);
    act(() => store.remove(id));
    expect(result.current).toBeNull();
  });

  it("useUploadSummary aggregates the active items", async () => {
    const { store, requests, wrapper } = setup();
    const { result } = renderHook(() => useUploadSummary(), {
      wrapper,
    });
    expect(result.current).toEqual({
      active: 0,
      percent: 0,
      total: 0,
      totalBytes: 0,
      uploadedBytes: 0,
    });
    await act(async () => {
      store.add([
        makeFile("a.txt", 100),
        makeFile("b.txt", 300),
      ]);
      await flush();
    });
    await act(async () => {
      requests[1]?.progress(200, 300);
      await flush();
    });
    expect(result.current).toEqual({
      active: 2,
      percent: 50,
      total: 2,
      totalBytes: 400,
      uploadedBytes: 200,
    });
  });

  it("useUploadEvents delivers events and unsubscribes on unmount", async () => {
    const { store, requests, wrapper } = setup();
    const onItemDone = vi.fn();
    const onBatchSettled = vi.fn();
    const onItemFailed = vi.fn();
    const hook = renderHook(
      () =>
        useUploadEvents({
          onBatchSettled,
          onItemDone,
          onItemFailed,
        }),
      {
        wrapper,
      },
    );
    await act(async () => {
      store.add([
        makeFile("a.txt"),
        makeFile("b.txt"),
      ]);
      await flush();
    });
    await act(async () => {
      requests[0]?.succeed();
      requests[1]?.respond(403);
      await flush();
    });
    expect(onItemDone).toHaveBeenCalledTimes(1);
    expect(onItemFailed).toHaveBeenCalledTimes(1);
    expect(onBatchSettled).toHaveBeenCalledWith(
      expect.objectContaining({
        failed: 1,
        succeeded: 1,
      }),
    );

    hook.unmount();
    await act(async () => {
      store.add([
        makeFile("c.txt"),
      ]);
      await flush();
      requests[2]?.succeed();
      await flush();
    });
    expect(onItemDone).toHaveBeenCalledTimes(1);
  });

  it("useUploadEvents always calls the latest handlers", async () => {
    const { store, requests, wrapper } = setup();
    const calls: string[] = [];
    function Toasts() {
      const [label, setLabel] = useState("first");
      useUploadEvents({
        onItemDone: () => calls.push(label),
      });
      useEffect(() => {
        setLabel("second");
      }, []);
      return null;
    }
    render(<Toasts />, {
      wrapper,
    });
    await act(async () => {
      store.add([
        makeFile("a.txt"),
      ]);
      await flush();
      requests[0]?.succeed();
      await flush();
    });
    expect(calls).toEqual([
      "second",
    ]);
  });

  it("useWarnBeforeUnload prompts only while uploads are active", async () => {
    const { store, requests, wrapper } = setup();
    renderHook(() => useWarnBeforeUnload(), {
      wrapper,
    });
    const fire = () => {
      const event = new Event("beforeunload", {
        cancelable: true,
      });
      window.dispatchEvent(event);
      return event.defaultPrevented;
    };
    expect(fire()).toBe(false);
    await act(async () => {
      store.add([
        makeFile("a.txt"),
      ]);
      await flush();
    });
    expect(fire()).toBe(true);
    await act(async () => {
      requests[0]?.succeed();
      await flush();
    });
    expect(fire()).toBe(false);
  });
});
