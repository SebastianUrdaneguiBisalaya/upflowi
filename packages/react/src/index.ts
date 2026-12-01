// @upflowi/react — headless React adapter over @upflowi/core.
//
// This is the only file that decides the package's public surface (see AGENTS.md, section 1).

export type { UploadItemErrorCode, UploadItemErrorOptions } from "./errors.js";
export {
  ItemCancelledError,
  ItemDuplicateFileIdError,
  ItemFinalizeError,
  ItemPrepareError,
  ItemUploadError,
  ItemValidationError,
  UploadItemError,
  UploadStoreDestroyedError,
} from "./errors.js";
export type { UploadActions, UploadSummary } from "./hooks.js";
export {
  shallowEqual,
  summarizeUploads,
  useUploadActions,
  useUploadEvents,
  useUploadItem,
  useUploadSummary,
  useUploads,
  useWarnBeforeUnload,
} from "./hooks.js";
export type { UploadProviderProps } from "./provider.js";
export { UploadProvider, useUploadStore } from "./provider.js";
export { createUploadStore, isActiveItem } from "./store.js";
export type {
  AddContextArgs,
  BatchSummary,
  PrepareResult,
  UploadEventHandlers,
  UploadItem,
  UploadItemState,
  UploadStepHelpers,
  UploadStoreConfig,
  UploadsSnapshot,
  UploadsStore,
  UploadsStoreEventMap,
} from "./types.js";
