import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { MODEL, modelFolder } from "./model.js";

// The search model on this server's processor, as it was measured (scripts/memory-bench/lib/embed.mjs, `granite-107m`):
// nothing before a question or a stored text, at most 512 tokens with the end token kept, the first token's numbers made
// into a vector of length 1, one text per run. The model's two packages are loaded only here, when a model is: neod's own
// process never loads them.

export interface Embedder {
	dims: 384;
	/** One vector of unit length for each text. */
	embed(texts: string[]): Promise<Float32Array[]>;
	close(): Promise<void>;
}

const MAX_TOKENS = 512;

function normalised(vector: Float32Array) {
	const length = Math.hypot(...vector) || 1;
	return vector.map((value) => value / length);
}

/** An embedder from the parts of the real one (tokenizer, inference session), so that they can be faked. */
export function createEmbedder(parts: {
	/** The token ids of a text, with its start and end token. */
	tokenize(text: string): number[];
	/** The hidden state of every token of each row. */
	run(
		ids: number[][],
		mask: number[][],
	): Promise<{ data: Float32Array; hidden: number }>;
	close(): Promise<void>;
}): Embedder {
	const { dims } = MODEL;
	/** As the model's tokenizer cuts: the text is shortened, the end token stays. */
	const cut = (ids: number[]) =>
		ids.length <= MAX_TOKENS
			? ids
			: [...ids.slice(0, MAX_TOKENS - 1), ids[ids.length - 1] as number];

	return {
		dims,
		async embed(texts) {
			const vectors: Float32Array[] = [];
			for (const text of texts) {
				const ids = cut(parts.tokenize(text));
				const { data, hidden } = await parts.run([ids], [ids.map(() => 1)]);
				if (hidden !== dims) throw new Error("The model gives another width");
				// the first token stands for the whole text
				vectors.push(normalised(data.slice(0, dims)));
			}
			return vectors;
		},
		close: () => parts.close(),
	};
}

/** The threads the model is given: half the processors, at least 1 and at most 4. */
export const indexThreads = (cpus: number): number =>
	Math.max(1, Math.min(4, Math.floor(cpus / 2)));

/** Loads the model from the folder that holds its three checked files. */
export async function loadEmbedder(
	folder: string,
	{ threads }: { threads: number },
): Promise<Embedder> {
	const { Tokenizer } = await import("@huggingface/tokenizers");
	const ort = await import("onnxruntime-node");
	const read = async (name: string) =>
		JSON.parse(await readFile(join(folder, name), "utf8"));
	const config = await read("tokenizer_config.json");
	const tokenizer = new Tokenizer(await read("tokenizer.json"), config);
	// a given number of threads: the runtime then pins none of them to a processor
	const session = await ort.InferenceSession.create(
		join(folder, "model.onnx"),
		{
			intraOpNumThreads: threads,
			interOpNumThreads: 1,
			executionMode: "sequential",
			graphOptimizationLevel: "all",
		},
	);
	const output =
		["token_embeddings", "last_hidden_state"].find((name) =>
			session.outputNames.includes(name),
		) ?? (session.outputNames[0] as string);
	const tensor = (rows: number[][]) =>
		new ort.Tensor("int64", BigInt64Array.from(rows.flat(), BigInt), [
			rows.length,
			rows[0]?.length ?? 0,
		]);

	return createEmbedder({
		tokenize: (text) => tokenizer.encode(text).ids,
		async run(ids, mask) {
			const feeds: Record<string, InstanceType<typeof ort.Tensor>> = {
				input_ids: tensor(ids),
				attention_mask: tensor(mask),
				token_type_ids: tensor(mask.map((row) => row.map(() => 0))),
			};
			// only those the model takes
			const known = Object.fromEntries(
				session.inputNames.map((name) => [name, feeds[name]]),
			) as Record<string, InstanceType<typeof ort.Tensor>>;
			const result = (await session.run(known, [output]))[output];
			const hidden = result?.dims.length === 3 ? Number(result.dims[2]) : 0;
			return { data: result?.data as Float32Array, hidden };
		},
		close: () => session.release(),
	});
}

/** The embedder of the model folder below `dir`, or null while its files are not all checked. */
export function embedderFrom(
	dir: string,
	threads: number,
	load: typeof loadEmbedder = loadEmbedder,
): () => Promise<Embedder | null> {
	const folder = modelFolder(dir);
	return async () =>
		existsSync(join(folder, "verified.json"))
			? load(folder, { threads })
			: null;
}
