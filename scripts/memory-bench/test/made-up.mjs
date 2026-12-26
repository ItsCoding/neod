// 500 made-up pieces with seeded vectors: enough to try an engine, the same on every run.

export const DIMS = 64;
export const MARKER = "ZqxMarker7F3a9C1e5B2d8046Aa";
/** A text only the project that gets deleted holds. */
export const secretOf = (id) => `quibblewick${id} harbours${id}`;

/** A repeatable stream of numbers in [0, 1) (mulberry32). */
const randomFrom = (seed) => {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = state;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
};

/** A vector of length 1, the same for the same seed. */
export const vectorOf = (seed, dims = DIMS) => {
	const random = randomFrom(seed * 7919 + 1);
	const vector = Float32Array.from({ length: dims }, () => random() - 0.5);
	const length = Math.hypot(...vector);
	for (let i = 0; i < dims; i++) vector[i] /= length;
	return vector;
};

const WORDS = "stream parser volume socket garden window copper signal".split(
	" ",
);

/** 10 pieces belong to "gone" (2 %: less than what makes a database rewrite on its own), 20 to "small". */
const projectOf = (id) => {
	if (id % 50 === 7) return "gone";
	if (id % 25 === 3) return "small";
	return id % 3 === 0 ? "other" : "main";
};

export const pieceOf = (id) => {
	const project = projectOf(id);
	const words = [WORDS[id % WORDS.length], WORDS[(id >> 3) % WORDS.length]];
	return {
		id,
		project,
		kind: id % 2 ? "code" : id % 4 ? "de" : "en",
		time: 1_700_000_000_000 + id * 1000,
		text:
			project === "gone"
				? `${secretOf(id)} common ${words.join(" ")}`
				: `unique${id}word common ${words.join(" ")} and some more text to fill the piece`,
		vector: vectorOf(id),
	};
};

export const pieces = (count = 500) =>
	Array.from({ length: count }, (_, id) => pieceOf(id));
