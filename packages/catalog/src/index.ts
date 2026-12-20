// Pure adapters: a catalog's source file in, neo's manifest out. No network and no disk (the fetcher of the server reads).

export * from "./adapters.js";
export * from "./caprover.js";
export * from "./casaos.js";
export * from "./casaos-stores.js";
export * from "./categories.js";
export * from "./compose.js";
export * from "./coolify.js";
export * from "./dokploy.js";
export * from "./generate.js";
export * from "./merge.js";
export { BUSYBOX } from "./owner.js";
export * from "./render.js";
export * from "./runtipi.js";
export {
	isDuplicate,
	knownBases,
	type Setup,
	setupsOf,
	splitSetup,
} from "./setups.js";
export type { SourceFiles } from "./source.js";
export * from "./umbrel.js";
