// Node module hooks for the Assistant specs: they patch `createHost` of `@neo/host` (the built `packages/host/dist/index.js`) so the
// mock host gets what only the real host has, a host shell, and a few scripted guest commands. Nothing of this is in product
// code: the server starts with `--import <assistant-host-preload.mjs>` only when a spec asks for it (`E2E_NODE_ARGS`).
const DECORATE = new URL("./assistant-host.mjs", import.meta.url).href;

export async function load(url, context, nextLoad) {
	const result = await nextLoad(url, context);
	if (!url.endsWith("/packages/host/dist/index.js") || result.source == null)
		return result;
	const source = result.source.toString();
	if (!source.includes("export function createHost("))
		throw new Error("assistant e2e hook: createHost not found in @neo/host");
	const patched = `import { decorateHost } from ${JSON.stringify(DECORATE)};
${source.replace("export function createHost(", "function createHostOriginal(")}
export function createHost(env, options) {
	return decorateHost(createHostOriginal(env, options));
}
`;
	return { ...result, source: patched, shortCircuit: true };
}
