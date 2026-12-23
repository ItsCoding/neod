// At most `max` things open at once; for the next one, the longest unused is closed.

export const keepOpen = (max, open, close) => {
	// A Map keeps the order in which its keys were set: the first is the longest unused.
	const held = new Map();
	const drop = (key) => {
		const value = held.get(key);
		if (value === undefined) return;
		held.delete(key);
		close(value, key);
	};
	return {
		get(key) {
			let value = held.get(key);
			if (value === undefined) {
				while (held.size >= max) drop(held.keys().next().value);
				value = open(key);
			} else held.delete(key);
			held.set(key, value);
			return value;
		},
		drop,
		/** `keys` with the open ones first: going through them in a fixed order would close each just before its turn. */
		openFirst: (keys) => [
			...keys.filter((key) => held.has(key)),
			...keys.filter((key) => !held.has(key)),
		],
		get size() {
			return held.size;
		},
		closeAll() {
			for (const key of [...held.keys()]) drop(key);
		},
	};
};
