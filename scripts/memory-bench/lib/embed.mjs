// The embedding models, each as its model card says: the prefix of a question and of a stored text, which token stands for the
// whole text, the longest input, and how many numbers are kept. The quotes are from the cards at the pinned commits that
// sources.json downloads; test fixture reference.json holds what the reference implementation says for five texts.
import { readFileSync } from "node:fs";
import { join } from "node:path";

export const MODELS = {
	// https://huggingface.co/intfloat/multilingual-e5-small
	// "Each input text should start with "query: " or "passage: ", even for non-English texts."
	// "embeddings = average_pool(outputs.last_hidden_state, batch_dict['attention_mask'])", then "normalize embeddings".
	// "Long texts will be truncated to at most 512 tokens."
	"e5-small": {
		dims: 384,
		native: 384,
		maxTokens: 512,
		pooling: "mean",
		prefix: { query: "query: ", passage: "passage: " },
	},
	// https://huggingface.co/ibm-granite/granite-embedding-107m-multilingual
	// "Perform pooling. granite-embedding-107m-multilingual uses CLS Pooling": "query_embeddings = model_output[0][:, 0]",
	// then "normalize the embeddings". The card's code puts nothing before a text, for questions or documents.
	// "has a context length of 512 tokens (longer texts will be truncated to this size)".
	"granite-107m": {
		dims: 384,
		native: 384,
		maxTokens: 512,
		pooling: "cls",
		prefix: { query: "", passage: "" },
	},
	// https://huggingface.co/Snowflake/snowflake-arctic-embed-m-v2.0
	// "For optimal retrieval quality, use the CLS token to embed each text portion and use the query prefix below (just on the
	// query)": "query_prefix = 'query: '", "max_length=8192". "vector truncation via MRL to decrease vector size by 3x": 256 of
	// the 768 numbers, normalised again.
	"arctic-m-v2": {
		dims: 256,
		native: 768,
		maxTokens: 8192,
		pooling: "cls",
		prefix: { query: "query: ", passage: "" },
	},
	// https://huggingface.co/hotchpotch/bekko-embedding-v1-a25m
	// "Queries and documents go through the same `encode()` call — no prefixes or task instructions needed. Pass
	// `normalize_embeddings=True`". "Max sequence length | 8192 tokens", "Pooling | Mean pooling". "That filename
	// [onnx/model.onnx] is the compact default (static embedding table in `int8`), while Transformer computation remains
	// `fp32`."
	"bekko-a25m": {
		dims: 384,
		native: 384,
		maxTokens: 8192,
		pooling: "mean",
		prefix: { query: "", passage: "" },
	},
	// https://huggingface.co/google/embeddinggemma-2, ONNX: https://huggingface.co/onnx-community/embeddinggemma-2-ONNX
	// "Web / document search | Asymmetric | `task: search result | query: {query}` | `title: {title} | text: {content}`",
	// "Use `title: none` when no title is available". "Context Window | 8,192 tokens". The pooled vector is the graph's
	// own output `sentence_embedding`. "The supported dimensions are 768, 512, 256, and 128"; "Re-normalize after
	// truncating". The card has a code retrieval prompt too; a search does not know that a question is about code, so every
	// question gets the search prompt. `cuts` are the lengths quality is measured at, `dims` the one kept.
	"gemma-2": {
		dims: 256,
		cuts: [256, 768],
		native: 768,
		maxTokens: 8192,
		pooling: "model",
		prefix: {
			query: "task: search result | query: ",
			passage: "title: none | text: ",
		},
	},
};

const normalise = (vector) => {
	let sum = 0;
	for (const x of vector) sum += x * x;
	const length = Math.sqrt(sum) || 1;
	for (let i = 0; i < vector.length; i++) vector[i] /= length;
	return vector;
};

/**
 * An embedder from its three parts, so that the parts of the real one (tokenizer, inference session) can be faked.
 * `tokenize` gives the token ids with the start and end token; `run` gives the hidden state of every token of a padded batch.
 */
export function createEmbedder(
	spec,
	{ tokenize, padId, run, close = async () => {} },
	{ batchSize = 32 } = {},
) {
	const ids = (text) => {
		const all = tokenize(text);
		// As the reference tokenizers cut: the text is shortened, the end token stays.
		return all.length <= spec.maxTokens
			? all
			: [...all.slice(0, spec.maxTokens - 1), all.at(-1)];
	};

	// Cut to `dims` before the length is made 1.
	const runBatch = async (batch) => {
		const length = Math.max(...batch.map((row) => row.length));
		const padded = batch.map((row) => [
			...row,
			...new Array(length - row.length).fill(padId),
		]);
		const mask = batch.map((row) =>
			padded[0].map((_, at) => (at < row.length ? 1 : 0)),
		);
		const { data, hidden } = await run(padded, mask);
		return batch.map((row, r) => {
			const vector = new Float32Array(spec.dims);
			// The model's own vector for the text, the mean over the text's own tokens, or the first of them.
			const first = r * (spec.pooling === "model" ? 1 : length) * hidden;
			const tokens = spec.pooling === "mean" ? row.length : 1;
			for (let t = 0; t < tokens; t++)
				for (let h = 0; h < spec.dims; h++)
					vector[h] += data[first + t * hidden + h] / tokens;
			return normalise(vector);
		});
	};

	const tokenIds = (text, role) => {
		const prefix = spec.prefix[role];
		if (prefix === undefined) throw new Error(`unknown role: ${role}`);
		return ids(prefix + text);
	};

	return {
		dims: spec.dims,
		/** The token ids the model is given for a text, to compare them with the reference tokenizer. */
		tokenIds,
		async embed(texts, role) {
			const rows = texts.map((text, at) => ({ at, ids: tokenIds(text, role) }));
			// Texts of like length together, so that little of a batch is padding.
			rows.sort((a, b) => a.ids.length - b.ids.length);
			const vectors = new Array(texts.length);
			for (let from = 0; from < rows.length; from += batchSize) {
				const batch = rows.slice(from, from + batchSize);
				const result = await runBatch(batch.map((row) => row.ids));
				batch.forEach((row, i) => {
					vectors[row.at] = result[i];
				});
			}
			return vectors;
		},
		close,
	};
}

/**
 * The embedder of one model, from the folder that holds its `model.onnx`, `tokenizer.json` and `tokenizer_config.json`.
 * `threads` is the number of threads of the runtime; the calling thread is one of them.
 */
export async function loadEmbedder(
	model,
	dir,
	{ threads = 4, batchSize = 32, dims } = {},
) {
	if (!MODELS[model]) throw new Error(`unknown model: ${model}`);
	const spec = { ...MODELS[model], ...(dims ? { dims } : {}) };
	// Only needed here; the tests of the rest run without this folder's packages.
	const { Tokenizer } = await import("@huggingface/tokenizers");
	const ort = await import("onnxruntime-node");
	const read = (name) => JSON.parse(readFileSync(join(dir, name), "utf8"));
	const config = read("tokenizer_config.json");
	const tokenizer = new Tokenizer(read("tokenizer.json"), config);
	// A given number of threads: the runtime then pins none of them to a processor (see the report of task 4).
	const session = await ort.InferenceSession.create(join(dir, "model.onnx"), {
		intraOpNumThreads: threads,
		interOpNumThreads: 1,
		executionMode: "sequential",
		graphOptimizationLevel: "all",
	});
	const wanted =
		spec.pooling === "model"
			? ["sentence_embedding"]
			: ["token_embeddings", "last_hidden_state"];
	const output =
		wanted.find((name) => session.outputNames.includes(name)) ??
		session.outputNames[0];
	// A model that also takes pictures or sound wants those inputs even for a text: no row of the model's width.
	const nothing = Object.fromEntries(
		(session.inputMetadata ?? [])
			.filter((input) => input.name.endsWith("_features"))
			.map((input) => [
				input.name,
				new ort.Tensor("float32", new Float32Array(0), [0, input.shape[1]]),
			]),
	);
	const tensor = (rows) =>
		new ort.Tensor("int64", BigInt64Array.from(rows.flat(), BigInt), [
			rows.length,
			rows[0].length,
		]);

	const padId = tokenizer.token_to_id(config.pad_token?.content ?? "<pad>");
	if (padId === undefined) throw new Error(`${model}: no padding token`);

	return createEmbedder(
		spec,
		{
			padId,
			tokenize: (text) => tokenizer.encode(text).ids,
			run: async (ids, mask) => {
				const feeds = {
					input_ids: tensor(ids),
					attention_mask: tensor(mask),
					token_type_ids: tensor(mask.map((row) => row.map(() => 0))),
				};
				const known = Object.fromEntries(
					session.inputNames.map((name) => [
						name,
						feeds[name] ?? nothing[name],
					]),
				);
				const result = (await session.run(known, [output]))[output];
				const shape = spec.pooling === "model" ? 2 : 3;
				if (result.dims.length !== shape || result.dims.at(-1) !== spec.native)
					throw new Error(`${model}: unexpected output ${result.dims}`);
				return { data: result.data, hidden: spec.native };
			},
			close: () => session.release(),
		},
		{ batchSize },
	);
}
