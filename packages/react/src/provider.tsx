"use client";

import {
  createContext,
  type ReactNode,
  useContext,
  useEffect,
  useState,
} from "react";
import { createUploadStore } from "./store.js";
import type { UploadStoreConfig, UploadsStore } from "./types.js";

const UploadStoreContext = createContext<UploadsStore<unknown, unknown> | null>(
  null,
);

/** How many providers currently have each store mounted (StrictMode remounts the same one). */
const mounted = new WeakMap<object, number>();

/** Props of {@link UploadProvider}: either an existing `store`, or a `config` to create one from. */
export type UploadProviderProps<TContext = undefined, TMeta = undefined> = {
  readonly children?: ReactNode;
  /**
   * Whether unmounting the provider cancels every active upload. Defaults to `true`. A store created
   * from `config` is always destroyed on unmount; a `store` you pass in is only `cancelAll()`-ed, so
   * it stays usable if the provider mounts again.
   */
  readonly cancelOnUnmount?: boolean;
} & (
  | {
      /** A store you created yourself (e.g. at module level with `createUploadStore`). */
      readonly store: UploadsStore<TContext, TMeta>;
      readonly config?: never;
    }
  | {
      /** Creates a store once, on first render; later changes to this prop are ignored. */
      readonly config: UploadStoreConfig<TContext, TMeta>;
      readonly store?: never;
    }
);

/**
 * Makes an upload store available to the hooks below. Mount it in a persistent layout (e.g. the
 * Next.js App Router root `layout.tsx`, through a client component): uploads keep running across
 * client-side navigations for as long as it stays mounted, no matter which component called `add`.
 *
 * @example
 * ```tsx
 * "use client";
 * import { UploadProvider } from "@upflowi/react";
 * import { uploads } from "./uploads-store";
 *
 * export function Providers({ children }: { children: React.ReactNode }) {
 *   return <UploadProvider store={uploads}>{children}</UploadProvider>;
 * }
 * ```
 */
export function UploadProvider<TContext = undefined, TMeta = undefined>(
  props: UploadProviderProps<TContext, TMeta>,
): ReactNode {
  const { children, cancelOnUnmount = true } = props;
  const [owned] = useState<UploadsStore<TContext, TMeta> | null>(() =>
    props.config !== undefined ? createUploadStore(props.config) : null,
  );
  const store = owned ?? props.store;
  if (store === undefined) {
    throw new TypeError(
      "<UploadProvider> needs either a `store` or a `config`.",
    );
  }

  useEffect(() => {
    // Teardown is deferred by a microtask and cancelled if the effect re-runs right away, so React
    // StrictMode's development-only unmount/remount doesn't destroy a store that's still in use.
    mounted.set(store, (mounted.get(store) ?? 0) + 1);
    return () => {
      mounted.set(store, (mounted.get(store) ?? 1) - 1);
      queueMicrotask(() => {
        if ((mounted.get(store) ?? 0) > 0) {
          return;
        }
        if (owned !== null) {
          owned.destroy();
        } else if (cancelOnUnmount) {
          store.cancelAll();
        }
      });
    };
  }, [
    store,
    owned,
    cancelOnUnmount,
  ]);

  return (
    <UploadStoreContext.Provider
      value={store as unknown as UploadsStore<unknown, unknown>}
    >
      {children}
    </UploadStoreContext.Provider>
  );
}

/**
 * Returns the store from the nearest {@link UploadProvider}. Use it to reach store methods the hooks
 * don't wrap, or to pass the store to non-React code.
 *
 * @throws {TypeError} outside an `<UploadProvider>`.
 */
export function useUploadStore<
  TContext = undefined,
  TMeta = undefined,
>(): UploadsStore<TContext, TMeta> {
  const store = useContext(UploadStoreContext);
  if (store === null) {
    throw new TypeError(
      "Upload hooks must be used inside an <UploadProvider>.",
    );
  }
  return store as unknown as UploadsStore<TContext, TMeta>;
}
