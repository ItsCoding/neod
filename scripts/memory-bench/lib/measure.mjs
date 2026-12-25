// What the database measurement measures with: times, exact neighbours, memory of processes, files on disk.
import { execFileSync } from "node:child_process";
import {
	closeSync,
	openSync,
	readdirSync,
	readFileSync,
	readSync,
	statSync,
} from "node:fs";
import { join } from "node:path";

/** p50, p95 and the worst of a list of times, by the nearest rank. */
export const percentiles = (times) => {
	const sorted = [...times].sort((a, b) => a - b);
	const at = (share) =>
		sorted.length ? sorted[Math.ceil(share * sorted.length) - 1] : null;
	return { p50: at(0.5), p95: at(0.95), worst: at(1) };
};

/**
 * The exact nearest rows of each query by dot product, over all rows and for each group on its own (brute force). `add` takes
 * the vectors of the next rows, one after the other, and the group of each. `result()` is `{ all, <group>: [ids per query] }`.
 */
export const exactNeighbours = ({ queries, groups, k = 10 }) => {
	const dims = queries[0].length;
	const names = ["all", ...groups];
	const empty = () => ({
		scores: new Float64Array(k).fill(Number.NEGATIVE_INFINITY),
		ids: new Int32Array(k).fill(-1),
	});
	const best = queries.map(() => new Map(names.map((name) => [name, empty()])));
	let next = 0;
	// Kept sorted, best first; of two equal scores the earlier row stays in front.
	const keep = (list, score, id) => {
		if (score <= list.scores[k - 1]) return;
		let at = k - 1;
		while (at > 0 && list.scores[at - 1] < score) {
			list.scores[at] = list.scores[at - 1];
			list.ids[at] = list.ids[at - 1];
			at--;
		}
		list.scores[at] = score;
		list.ids[at] = id;
	};
	return {
		add(vectors, groupOfRow) {
			const rows = vectors.length / dims;
			for (let q = 0; q < queries.length; q++) {
				const query = queries[q];
				const lists = best[q];
				const all = lists.get("all");
				for (let row = 0, at = 0; row < rows; row++) {
					let a = 0;
					let b = 0;
					let c = 0;
					let d = 0;
					let i = 0;
					for (; i + 4 <= dims; i += 4) {
						a += query[i] * vectors[at + i];
						b += query[i + 1] * vectors[at + i + 1];
						c += query[i + 2] * vectors[at + i + 2];
						d += query[i + 3] * vectors[at + i + 3];
					}
					for (; i < dims; i++) a += query[i] * vectors[at + i];
					at += dims;
					const score = a + b + c + d;
					keep(all, score, next + row);
					const group = lists.get(groupOfRow[row]);
					if (group && group !== all) keep(group, score, next + row);
				}
			}
			next += rows;
		},
		result: () =>
			Object.fromEntries(
				names.map((name) => [
					name,
					best.map((lists) => [...lists.get(name).ids].filter((id) => id >= 0)),
				]),
			),
	};
};

/** Every file under the folders (or files) given. What is not there, or goes while being looked at, is left out. */
export const listFiles = (paths) => {
	const files = [];
	const walk = (path) => {
		try {
			if (!statSync(path).isDirectory()) return void files.push(path);
			for (const name of readdirSync(path)) walk(join(path, name));
		} catch (error) {
			if (error.code !== "ENOENT") throw error;
		}
	};
	for (const path of paths) walk(path);
	return files;
};

// An engine removes files while it works, also between their listing and the look at them.
const unlessGone = (look) => {
	try {
		return look();
	} catch (error) {
		if (error.code !== "ENOENT") throw error;
		return undefined;
	}
};

/** Bytes of the files: as long as they are, and as much room as they take (files made longer ahead take less). */
export const sizeOf = (paths) => {
	let bytes = 0;
	let allocated = 0;
	for (const file of listFiles(paths)) {
		const stat = unlessGone(() => statSync(file));
		bytes += stat?.size ?? 0;
		allocated += (stat?.blocks ?? 0) * 512;
	}
	return { bytes, allocated };
};

/** For each needle, the files under `paths` that hold its bytes. */
export const findInFiles = (paths, needles, chunkSize = 4 << 20) => {
	const overlap = Math.max(0, ...needles.map((needle) => needle.length - 1));
	const found = needles.map(() => []);
	const buffer = Buffer.alloc(chunkSize + overlap);
	for (const file of listFiles(paths)) {
		const handle = unlessGone(() => openSync(file, "r"));
		if (handle === undefined) continue;
		try {
			const missing = new Set(needles.keys());
			let kept = 0;
			for (let at = 0; missing.size; ) {
				const read = readSync(handle, buffer, kept, chunkSize, at);
				if (read === 0) break;
				at += read;
				const bytes = buffer.subarray(0, kept + read);
				for (const i of missing)
					if (bytes.indexOf(needles[i]) >= 0) {
						found[i].push(file);
						missing.delete(i);
					}
				kept = Math.min(overlap, bytes.length);
				buffer.copyWithin(0, bytes.length - kept, bytes.length);
			}
		} finally {
			closeSync(handle);
		}
	}
	return found;
};

// One `dd` for each file it is given; a file that is gone meanwhile is nothing to drop.
const DROP = `for file; do
	dd if="$file" iflag=nocache count=0 status=none 2>/dev/null || [ ! -e "$file" ] || exit 1
done`;
const FILES_PER_SHELL = 500;

/** Forgets the files in the page cache, so that the next read comes from the disk. */
export const dropCache = (paths) => {
	// The kernel only drops what is already written.
	execFileSync("sync");
	// An empty file has nothing in the cache, and an engine may leave thousands of them.
	const files = listFiles(paths).filter(
		(file) => unlessGone(() => statSync(file))?.size,
	);
	// From a shell: starting thousands of programs from a large process takes minutes.
	for (let at = 0; at < files.length; at += FILES_PER_SHELL)
		execFileSync("sh", [
			"-c",
			DROP,
			"drop",
			...files.slice(at, at + FILES_PER_SHELL),
		]);
};

/**
 * Memory of the processes, in bytes: PSS (shared pages counted by their share), of it the part that belongs to no file
 * (`anon`, what cannot be dropped) and the part that maps files. A process that is gone counts as nothing.
 */
export const memoryOf = (pids) => {
	const sum = { pss: 0, anon: 0, file: 0 };
	for (const pid of pids) {
		let text;
		try {
			text = readFileSync(`/proc/${pid}/smaps_rollup`, "utf8");
		} catch {
			continue;
		}
		const kilobytes = (name) =>
			Number(text.match(new RegExp(`^${name}:\\s+(\\d+) kB`, "m"))?.[1] ?? 0) *
			1024;
		sum.pss += kilobytes("Pss");
		sum.anon += kilobytes("Pss_Anon");
		sum.file += kilobytes("Pss_File");
	}
	return sum;
};

/** Looks at the memory of `pids()` every `everyMs` until `stop()`, which gives the highest seen. */
export const watchMemory = (pids, everyMs = 250) => {
	const peak = memoryOf(pids());
	const look = () => {
		const now = memoryOf(pids());
		for (const key of Object.keys(peak))
			peak[key] = Math.max(peak[key], now[key]);
	};
	const timer = setInterval(look, everyMs);
	return {
		stop() {
			clearInterval(timer);
			look();
			return peak;
		},
	};
};
