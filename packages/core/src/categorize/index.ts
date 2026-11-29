// Automatic categorization: pure, dependency-free, browser-safe, no logging.
// Desktop vendors this directory byte-identical, so keep it free of `node:`
// imports and runtime-specific globals.
export * from "./types.js";
export { merchantKey } from "./merchantKey.js";
export * from "./rules.js";
export * from "./merchantMemory.js";
export { HASH_BITS, NUM_BUCKETS, extractFeatures, featureGroups } from "./features.js";
export type { FeatureContext, SparseVector } from "./features.js";
export * from "./model.js";
export * from "./evaluate.js";
export * from "./pipeline.js";
export { fnv1a32, mulberry32 } from "./codec.js";
