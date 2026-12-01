# @upflowi/react

## 0.1.0

### Minor Changes

- 6e83302: Add `@upflowi/react`, a headless React adapter for `@upflowi/core`. It provides `createUploadStore`, a store that doesn't depend on React, with a `validate` → `prepare` → transfer → `finalize` pipeline, batch callbacks, throttled progress and immutable snapshots. On top of that it adds `<UploadProvider>` and the hooks `useUploads`, `useUploadActions`, `useUploadItem`, `useUploadEvents`, `useUploadSummary` and `useWarnBeforeUnload`, so uploads keep running across client-side navigations.
