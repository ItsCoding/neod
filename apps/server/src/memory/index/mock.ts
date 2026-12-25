import { createHash } from "node:crypto";
import type { Embedder } from "./embed.js";
import type { StoreKind } from "./store.js";
import { plainStore } from "./store-memory.js";
import { inProcessTransport, type Transport } from "./transport.js";
import { createWorker } from "./worker.js";

// The mock host's search index, and that of the tests of the app: the same worker in neod's own process, with the plain
// store and a stand-in for the model. No socket, no unit, nothing downloaded.

/** A vector from the words of a text: texts that share words are near each other. It knows nothing of meaning. */
const fakeEmbedder: Embedder = {
	dims: 384,
	async embed(texts) {
		return texts.map((text) => {
			const vector = new Float32Array(384);
			for (const word of text.toLowerCase().match(/\p{L}+/gu) ?? []) {
				const hash = createHash("sha256").update(word).digest();
				const at = hash.readUInt16BE(0) % 384;
				vector[at] = (vector[at] as number) + 1;
			}
			const length = Math.hypot(...vector) || 1;
			return vector.map((value) => value / length);
		});
	},
	async close() {},
};

export function inProcessIndex(
	dir: string,
	clock: () => number,
	store: StoreKind = plainStore,
): Transport {
	return inProcessTransport(() =>
		createWorker({
			dir,
			store,
			embedder: async () => fakeEmbedder,
			clock,
		}),
	);
}
