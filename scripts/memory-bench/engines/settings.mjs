// Every index and search setting of the three databases, in one place, so that a second setting can be measured. Each is what
// the database's own documentation recommends for about a million rows, or its default where the documentation says to leave it.
// A stored result is measured again when this file changes.

/** For all: how many of each ranking are joined into the answer of "both", and the k of reciprocal rank. */
export const HYBRID = { candidates: 40, rrfK: 60 };

export const LANCEDB = {
	// docs.lancedb.com/indexing/vector-index: with frequent filters IVF_PQ or IVF_RQ (HNSW has uneven times when filtering), and
	// IVF_PQ is the more accurate one for small vectors. Partitions are left to the default (8192 rows each).
	// Vectors have length 1, so the dot product is their cosine.
	distanceType: "dot",
	// "Larger values produce better recall and slower search"; 8 numbers per sub-vector is one the SIMD code is made for.
	dimsPerSubVector: 8,
	// The quantised codes pick 10 × k, the full vectors on disk rank them (the value the documentation's example uses).
	refineFactor: 10,
	// `nprobes` is left unset: "leave the probe settings unset and configure them only when recall is insufficient".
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
 * The word search of the three SQLite engines: a word of more than `share` of the pieces (and of more than `minDocs`) is
 * left out of the OR query, see `withoutCommon` in lib/words.mjs. `way: "plain"` searches all words, to compare.
 */
export const WORDS = { share: 0.1, minDocs: 1000 };
