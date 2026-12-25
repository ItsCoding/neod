// Every index and search setting of the three databases, in one place, so that a second setting can be measured. Each is what
// the database's own documentation recommends for about a million rows, or its default where the documentation says to leave it.
// A stored result is measured again when this file changes.

/** For all: how many of each ranking are joined into the answer of "both", and the k of reciprocal rank. */
export const HYBRID = { candidates: 40, rrfK: 60 };

export const LANCEDB = {
	// docs.lancedb.com/indexing/vector-index: with frequent filters IVF_PQ or IVF_RQ (HNSW has uneven times when filtering), and
	// IVF_PQ is the more accurate one for small vectors. Partitions are left to the default (8192 rows each).
	// Set by measuring, not by the documentation: the default found 7 % of the exact top 10 on our data, these settings 99 %
	// (`distanceType`, `refineFactor` and `nprobes`).
	distanceType: "cosine",
	// "Larger values produce better recall and slower search"; 8 numbers per sub-vector is one the SIMD code is made for.
	dimsPerSubVector: 8,
	// The quantised codes pick 30 × k, the full vectors on disk rank them.
	refineFactor: 30,
	// How many partitions a search looks into.
	nprobes: 100,
	// PQ with 8 bits learns 256 centres, so it needs as many rows.
	minRowsForVectorIndex: 256,
	// Scalar indexes for the filtered columns: bitmap for a few different values, B-tree for many.
	scalarIndexes: {
		project: "bitmap",
		kind: "bitmap",
		time: "btree",
		id: "btree",
	},
	// German, English and code in one column: no stemming and no stop words of one language; accents folded. The other two
	// engines are set the same way.
	fts: {
		baseTokenizer: "simple",
		lowercase: true,
		asciiFolding: true,
		stem: false,
		removeStopWords: false,
		withPosition: false,
	},
};

export const QDRANT = {
	port: 6333,
	// Vectors are normalised: Dot is Cosine without a second normalisation. "cold" keeps the originals on disk.
	distance: "Dot",
	vectorsMemory: "cold",
	// qdrant.tech/documentation/manage-data/quantization: "original cold, quantized pinned" keeps speed at a small footprint.
	quantization: { type: "int8", quantile: 0.99, memory: "pinned" },
	// Defaults.
	hnsw: { m: 16, ef_construct: 100 },
	// int8 is not ranked again by default; the documentation measured the largest gain of doing so with few dimensions.
	search: { rescore: true, oversampling: 2 },
	// The text index with BM25 scoring ("BM25 on a full-text index", the recommended way), processed like the other engines.
	// It stays in memory (the default); `on_disk: true` here is the second setting to measure for memory.
	text: {
		type: "text",
		tokenizer: "word",
		lowercase: true,
		ascii_folding: true,
		scoring: { type: "bm25" },
	},
	// The payload indexes are made before any point, so that HNSW builds the links that filtered searches need.
	payloadIndexes: {
		project: { type: "keyword", is_tenant: true },
		kind: { type: "keyword" },
		time: { type: "integer", lookup: false, range: true },
	},
	// Bulk upload: no HNSW while points arrive (0), then the default (KB of vectors).
	indexingThreshold: 10_000,
};

export const SQLITE_VEC = {
	// github.com/asg017/sqlite-vec, vec0: the project is a partition key (hundreds of rows or more per value), kind and time are
	// metadata columns, so that they filter inside the search.
	// The binary quantisation guide takes 8 × k by the bits and ranks them again with the full vectors.
	coarseFactor: 8,
	// Default of vec0 is 4096 at most.
	maxK: 4096,
	tokenize: "unicode61 remove_diacritics 2",
};

/**
 * The word search of the three SQLite engines: a word of more than `share` of the pieces (and of more than `minDocs`) does
 * not choose pieces, it only counts in their order, see `withoutCommon` in lib/words.mjs and `queriesOf` in lib/rank.mjs.
 * `way: "plain"` lets every word choose, to compare. Tried on 100,000 real pieces with 200 searches of words (2026-12-23):
 * with 0.05 the first 10 keep 95 % of those of `plain`, find the piece the words came from as often (152 of 160), and the
 * slowest 5 % take less than half as long. Leaving such words out altogether was faster, and lost up to 18 of the 152.
 */
export const WORDS = { share: 0.05, minDocs: 1000 };

/** One database per project (sqlite-per-project and vec1-per-project), and one collection for zvec. */
export const PER_PROJECT = {
	// Databases held open at once; the longest unused one is closed for the next.
	maxOpen: 64,
	// Page cache of one of them (better-sqlite3 would give each 16 MB); the files are in the system's cache anyway.
	cacheKiB: 512,
	// Words across projects: each gives its best `k + wordExtra`, which are then ranked with the counts of all (a file's own
	// counts put them in a slightly other order than the counts of all do).
	wordExtra: 10,
};

/**
 * sqlite-vec with one database per project: one bit per number picks, the full 32-bit vectors rank again
 * (github.com/asg017/sqlite-vec, site/guides/binary-quant.md). Not int8: `vec_quantize_int8` takes only the range -1 to 1
 * ('unit'), of which the numbers of a vector of length 1 and 384 numbers use a small part. The full vectors lie in a plain
 * table, so that a bit chunk is all a small project's vector table takes; `chunkSize` is vec0's `chunk_size` (1024 is the
 * default, and a chunk is taken whole).
 */
export const SQLITE_PER_PROJECT = {
	coarseFactor: 8,
	maxK: 4096,
	chunkSize: 256,
};

/**
 * SQLite's vec1 with one database per project (sqlite.org/vec1doc.html). A small project is searched exactly (the "flat"
 * index). From `trainRows` on, an index is trained for the project alone, so that a deleted project leaves nothing in a
 * shared model: IVF with about the square root of the pieces as buckets, trained on 100 pieces per bucket, and "opq"
 * ("if using modern embeddings from a neural network, use opq") with codes of 32 bytes (the recommended start). vec1 does
 * not rank again on its own; `rerank × k` are ranked by the full vectors, the documentation's "usually essential", its
 * example being 100 for 10; more of both found clearly more in a large project (see `RERANK` in memory/index/vec1.ts).
 */
export const VEC1 = {
	trainRows: 20_000,
	quantizer: "opq",
	codesize: 32,
	rerank: 100,
	nprobe: 0.3,
	trainThreads: 4,
};

/**
 * Zvec 0.9.0 with one collection per project. A small collection is searched exactly ("flat", its default); from
 * `trainRows` on, an IVF index with 8-bit numbers is made (the typings' `ZVecIVFIndexParams`; HNSW, its other main index,
 * is all in memory), with about the square root of the pieces as lists, and the candidates are ranked again with the full
 * vectors (`isUsingRefiner`, `scaleFactor × k`, the same 8 as for sqlite-vec). `nprobe` is left at its default. The words
 * are tokenized like the other engines' (no stemming; lower case, accents folded). Memory-mapped files (its default).
 */
export const ZVEC = {
	// Each open collection holds about 90 MB of its own memory (measured, also read-only), so fewer are held open than of
	// the SQLite files: 8 stay under the 1 GB a search may take.
	maxOpen: 8,
	trainRows: 20_000,
	search: { isUsingRefiner: true, scaleFactor: 8 },
	text: { tokenizerName: "standard", filters: ["lowercase", "ascii_folding"] },
	// Documents in one call.
	batch: 1000,
};
