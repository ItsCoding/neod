import { createHash } from "node:crypto";
import {
	appendFileSync,
	chmodSync,
	copyFileSync,
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmdirSync,
	rmSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { RunOnceSpec } from "@neo/host";

// The mock host has no Docker: this plays the move worker (`apps/server/icloud/move.py`) over the folders that are mounted, with the
// same protocol, the same journal and the same refusals, so that the move can be walked through in tests and in the dev panel.

const SYSTEM = new Set(["lost+found", "#recycle", "@eaDir", ".Trash-1000"]);
const PART = ".neo-part";
/** Passes over the source: what was added during one is copied in the next; a source that still changes after the last is refused. */
const PASSES = 3;

interface Piece {
	src: string;
	dst: string;
	exclude?: string[];
	optional?: boolean;
}
interface Transform {
	kind: "marker" | "split-keys" | "split-paths";
	from: string;
	to: string;
	keep?: "drive" | "photos";
}

class Fail extends Error {
	constructor(readonly code: string) {
		super(code);
	}
}

const sha = (path: string) =>
	createHash("sha256").update(readFileSync(path)).digest("hex");

const plain = (rel: string) => {
	if (rel === "") return rel;
	if (
		rel.startsWith("/") ||
		rel.split("/").some((p) => ["", ".", ".."].includes(p))
	)
		throw new Fail("filesystem");
	return rel;
};

function survey(root: string, pieces: Piece[]) {
	const files: { dst: string; src: string; size: number; mtimeMs: number }[] =
		[];
	const folders = new Set<string>();
	let odd = 0;
	for (const piece of pieces) {
		const src = plain(piece.src);
		const dst = plain(piece.dst);
		const skip = new Set((piece.exclude ?? []).map(plain));
		const base = src ? join(root, src) : root;
		if (!existsSync(base)) {
			if (piece.optional) continue;
			throw new Fail("source_missing");
		}
		const info = lstatSync(base);
		if (info.isSymbolicLink()) throw new Fail("source_links");
		if (info.isFile()) {
			files.push({ dst, src: base, size: info.size, mtimeMs: info.mtimeMs });
			continue;
		}
		folders.add(dst);
		const stack: string[] = [""];
		while (stack.length > 0) {
			const rel = stack.pop() as string;
			for (const entry of readdirSync(join(base, rel), {
				withFileTypes: true,
			})) {
				const below = rel ? `${rel}/${entry.name}` : entry.name;
				if (skip.has(below)) continue;
				const target = dst ? `${dst}/${below}` : below;
				if (entry.isDirectory()) {
					folders.add(target);
					stack.push(below);
				} else if (entry.isFile()) {
					const item = lstatSync(join(base, below));
					files.push({
						dst: target,
						src: join(base, below),
						size: item.size,
						mtimeMs: item.mtimeMs,
					});
				} else odd += 1;
			}
		}
	}
	if (odd) throw new Fail("source_links");
	return { files, folders };
}

function walkTarget(to: string): Map<string, number> {
	const found = new Map<string, number>();
	const stack: string[] = [""];
	while (stack.length > 0) {
		const rel = stack.pop() as string;
		for (const entry of readdirSync(join(to, rel), { withFileTypes: true })) {
			if (!rel && SYSTEM.has(entry.name)) continue;
			const below = rel ? `${rel}/${entry.name}` : entry.name;
			if (entry.isDirectory()) stack.push(below);
			else
				found.set(below, entry.isFile() ? lstatSync(join(to, below)).size : -1);
		}
	}
	return found;
}

function transform(
	spec: Transform,
	root: string,
	to: string,
): [string, number] | null {
	const out = plain(spec.to);
	let data: Buffer;
	if (spec.kind === "marker") {
		const from = join(root, plain(spec.from));
		if (!existsSync(from)) return null;
		data = readFileSync(from);
	} else {
		const from = join(root, plain(spec.from));
		if (!existsSync(from)) return null;
		const value = JSON.parse(readFileSync(from, "utf8")) as unknown;
		const drive = spec.keep === "drive";
		const mine = (key: string) => key.startsWith("Drive/") === drive;
		const cut =
			spec.kind === "split-keys"
				? Object.fromEntries(
						Object.entries(value as Record<string, unknown>).filter(([key]) =>
							mine(key),
						),
					)
				: (value as { path?: unknown }[]).filter((item) =>
						mine(String(item.path ?? "")),
					);
		data = Buffer.from(JSON.stringify(cut));
	}
	const final = join(to, out);
	mkdirSync(join(final, ".."), { recursive: true });
	writeFileSync(`${final}${PART}`, data, { mode: 0o640 });
	renameSync(`${final}${PART}`, final);
	return [out, data.length];
}

async function move(
	spec: RunOnceSpec,
	input: { pieces: Piece[]; transforms?: Transform[] },
	say: (event: string, fields?: Record<string, unknown>) => void,
): Promise<void> {
	const at = (target: string) =>
		spec.mounts.find((m) => m.target === target)?.source;
	const job = at("/job") as string;
	const root = at("/from") as string;
	const to = at("/to") as string;
	say("stage", { name: "survey" });
	let { files, folders } = survey(root, input.pieces);
	let totalBytes = files.reduce((n, f) => n + f.size, 0);
	say("survey", { files: files.length, bytes: totalBytes });
	if (!to || !existsSync(to)) throw new Fail("storage_unavailable");
	const journalFile = join(job, "journal.jsonl");
	const done = new Map<string, { s: number; m: number }>();
	const journaled = existsSync(journalFile);
	// a refused run leaves no journal: the next run asks the same question again
	if (!journaled && readdirSync(to).some((name) => !SYSTEM.has(name)))
		throw new Fail("target_not_empty");
	if (journaled)
		for (const line of readFileSync(journalFile, "utf8").split("\n")) {
			try {
				const item = JSON.parse(line) as { p: string; s: number; m: number };
				done.set(item.p, item);
			} catch {
				// a line cut by a kill
			}
		}
	else writeFileSync(journalFile, "");
	say("stage", { name: "copy" });
	for (let pass = 0; pass < PASSES; pass += 1) {
		for (const rel of [...folders].sort())
			mkdirSync(join(to, rel), { recursive: true });
		let count = 0;
		let bytes = 0;
		for (const file of files) {
			if (spec.signal?.aborted) throw new Fail("stopped");
			const final = join(to, file.dst);
			mkdirSync(join(final, ".."), { recursive: true });
			const known = done.get(file.dst);
			const have = existsSync(final) ? lstatSync(final) : null;
			if (
				known &&
				have?.isFile() &&
				have.size === file.size &&
				known.s === file.size &&
				known.m === file.mtimeMs
			) {
				// done before the stop
			} else {
				if (have && !done.has(file.dst)) throw new Fail("target_not_empty");
				const part = `${final}${PART}`;
				rmSync(part, { force: true });
				if (!existsSync(file.src)) throw new Fail("source_changed");
				copyFileSync(file.src, part);
				if (lstatSync(part).size !== file.size || sha(part) !== sha(file.src)) {
					rmSync(part, { force: true });
					throw new Fail("verify_failed");
				}
				chmodSync(part, (lstatSync(file.src).mode & 0o777) | 0o600);
				utimesSync(part, file.mtimeMs / 1000, file.mtimeMs / 1000);
				renameSync(part, final);
				const entry = {
					p: file.dst,
					s: file.size,
					h: sha(final),
					m: file.mtimeMs,
				};
				appendFileSync(journalFile, `${JSON.stringify(entry)}\n`);
				done.set(file.dst, entry);
			}
			count += 1;
			bytes += file.size;
			say("progress", { files: count, bytes, total: files.length, totalBytes });
		}
		const made: [string, number][] = [];
		for (const spec2 of input.transforms ?? []) {
			const item = transform(spec2, root, to);
			if (item) made.push(item);
		}
		const expected = new Map<string, number>([
			...files.map((f) => [f.dst, f.size] as [string, number]),
			...made,
		]);
		const found = walkTarget(to);
		let bad = 0;
		for (const [rel, size] of expected) if (found.get(rel) !== size) bad += 1;
		for (const rel of found.keys())
			if (!expected.has(rel) && !rel.endsWith(PART)) bad += 1;
		if (bad) throw new Fail("verify_failed");
		// the source is surveyed again: what it holds now is what was copied, or only more of it (one more pass)
		const again = survey(root, input.pieces);
		const before = listing(files);
		const after = listing(again.files);
		if (
			![...folders].every((f) => again.folders.has(f)) ||
			!grew(before, after)
		)
			throw new Fail("source_changed");
		if (after.size === before.size && again.folders.size === folders.size) {
			say("done", { files: count, bytes });
			return;
		}
		files = again.files;
		folders = again.folders;
		totalBytes = files.reduce((n, f) => n + f.size, 0);
		say("survey", { files: files.length, bytes: totalBytes });
	}
	throw new Fail("source_changed");
}

/** Every file of a survey with its size and time. */
const listing = (files: { dst: string; size: number; mtimeMs: number }[]) =>
	new Map(files.map((f) => [f.dst, `${f.size}:${f.mtimeMs}`]));
/** The source holds everything it held, with the same size and time, and perhaps more. */
const grew = (before: Map<string, string>, after: Map<string, string>) =>
	[...before].every(([rel, item]) => after.get(rel) === item);

function rename(
	spec: RunOnceSpec,
	input: { from: string; to: string },
	say: (event: string, fields?: Record<string, unknown>) => void,
): void {
	const space = spec.mounts.find((m) => m.target === "/space")
		?.source as string;
	const from = join(space, plain(input.from));
	const to = join(space, plain(input.to));
	if (!existsSync(from) || !lstatSync(from).isDirectory())
		throw new Fail("source_missing");
	if (
		existsSync(to) &&
		(!lstatSync(to).isDirectory() || readdirSync(to).length > 0)
	)
		throw new Fail("target_not_empty");
	mkdirSync(join(to, ".."), { recursive: true });
	renameSync(from, to);
	say("done", { files: 0, bytes: 0 });
}

function aside(
	spec: RunOnceSpec,
	input: { name: string; new: string; exact?: boolean },
	say: (event: string, fields?: Record<string, unknown>) => void,
): void {
	const parent = spec.mounts.find((m) => m.target === "/parent")
		?.source as string;
	for (const part of [input.name, input.new])
		if (
			["", ".", ".."].includes(part) ||
			part.includes("/") ||
			part.includes("\0")
		)
			throw new Fail("filesystem");
	const from = join(parent, input.name);
	if (!existsSync(from) || !lstatSync(from).isDirectory())
		throw new Fail("source_missing");
	let name = input.new;
	if (input.exact) {
		// never numbered: a folder with nothing in it is taken away, anything else stops the move
		const taken = join(parent, input.new);
		let other = null;
		try {
			other = lstatSync(taken);
		} catch {
			// the name is free
		}
		if (other) {
			if (!other.isDirectory() || readdirSync(taken).length > 0)
				throw new Fail("name_taken");
			rmdirSync(taken);
		}
	} else
		for (let n = 2; existsSync(join(parent, name)) && n < 100; n += 1)
			name = `${input.new}-${n}`;
	renameSync(from, join(parent, name));
	say("aside", { name });
	say("done", { files: 0, bytes: 0 });
}

export const MOVE_MODES = ["move", "rename", "aside"];

/** Plays one run of the move worker. Returns its exit code (0 done, 1 failed, 3 stopped). */
export async function playMove(
	spec: RunOnceSpec,
	input: Record<string, unknown> & { mode: string },
): Promise<number> {
	const say = (event: string, fields: Record<string, unknown> = {}) =>
		spec.onLine(JSON.stringify({ event, ...fields }));
	try {
		if (input.mode === "move")
			await move(spec, input as unknown as Parameters<typeof move>[1], say);
		else if (input.mode === "rename")
			rename(spec, input as unknown as Parameters<typeof rename>[1], say);
		else aside(spec, input as unknown as Parameters<typeof aside>[1], say);
		return 0;
	} catch (error) {
		const code = error instanceof Fail ? error.code : "filesystem";
		say("error", { code, detail: "mock" });
		return code === "stopped" ? 3 : 1;
	}
}
