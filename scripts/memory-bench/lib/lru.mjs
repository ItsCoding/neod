// What the engines with one database per project share: the name of a project's database, and how many are open at once.
import { createHash } from "node:crypto";

/** A name that says nothing of the project and can hold any name. */
export const keyOf = (project) =>
	`p-${createHash("sha256").update(project).digest("hex").slice(0, 32)}`;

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
		/** Takes it out without closing it. */
		forget(key) {
			held.delete(key);
		},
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
