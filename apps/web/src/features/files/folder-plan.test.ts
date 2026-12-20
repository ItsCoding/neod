import { describe, expect, it } from "vitest";
import {
	type FolderPlan,
	type PlanLimits,
	planFromEntry,
	planFromPicked,
	segmentProblem,
} from "./folder-plan";

const LIMITS: PlanLimits = {
	maxFileBytes: 1000,
	maxEntries: 50,
	maxDepth: 4,
	maxBytes: 5000,
};

function picked(path: string, content = "x"): File {
	const file = new File([content], path.split("/").pop() ?? "", {});
	Object.defineProperty(file, "webkitRelativePath", { value: path });
	return file;
}

const plan = (r: ReturnType<typeof planFromPicked>[number]): FolderPlan => {
	if (!r.ok) throw new Error(r.error);
	return r.plan;
};
const names = (p: FolderPlan) =>
	p.items.map((i) => `${i.segments.join("/")}${i.dir ? "/" : ""}`);

describe("planFromPicked (a folder chosen with the picker)", () => {
	it("makes the folders first, parents before what is in them, and counts", () => {
		const [result, ...rest] = planFromPicked(
			[
				picked("pics/a.jpg", "12345"),
				picked("pics/2026/b.jpg", "123"),
				picked("pics/2026/jan/c.jpg", "1"),
				picked("pics/readme.txt", ""),
			],
			LIMITS,
		);
		expect(rest).toEqual([]);
		const p = plan(result as never);
		expect(p.name).toBe("pics");
		expect(names(p)).toEqual([
			"pics/",
			"pics/a.jpg",
			"pics/2026/",
			"pics/2026/b.jpg",
			"pics/2026/jan/",
			"pics/2026/jan/c.jpg",
			"pics/readme.txt",
		]);
		expect([p.files, p.dirs, p.bytes]).toEqual([4, 3, 9]);
		// no entry comes before its parent
		const seen = new Set<string>();
		for (const item of p.items) {
			const parent = item.segments.slice(0, -1).join("/");
			if (parent) expect(seen.has(parent)).toBe(true);
			if (item.dir) seen.add(item.segments.join("/"));
		}
	});

	it("keeps several folders apart, and one that is refused does not stop the other", () => {
		const results = planFromPicked(
			[
				picked("good/a.txt"),
				picked("bad/b.txt", "x".repeat(2000)),
				picked("good/c.txt"),
			],
			LIMITS,
		);
		const good = results.find((r) => r.ok);
		const bad = results.find((r) => !r.ok);
		expect(good?.ok && good.plan.name).toBe("good");
		expect(good?.ok && good.plan.files).toBe(2);
		expect(bad?.ok === false && bad.error).toMatch(
			/larger than the upload limit/,
		);
	});

	it("refuses names the host cannot have: .. a slash-less control character, too long", () => {
		const long = "n".repeat(256);
		for (const path of [
			"top/../etc/passwd",
			"top/./x",
			"top/a\nb",
			`top/${long}`,
			"top//x",
			"\u0000/x",
		]) {
			const [r] = planFromPicked([picked(path)], LIMITS);
			expect(r?.ok, path).toBe(false);
		}
		expect(segmentProblem("..")).toMatch(/cannot be used/);
		expect(segmentProblem("ok name.txt")).toBeNull();
		expect(segmentProblem("back\\slash")).toBeNull();
	});

	it("refuses what is too deep, too many, or too large, with a sentence", () => {
		const [deep] = planFromPicked([picked("t/a/b/c/d/e.txt")], LIMITS);
		expect(deep?.ok === false && deep.error).toMatch(
			/nested more than 4 folders deep/,
		);
		const many = Array.from({ length: 60 }, (_, i) => picked(`m/f${i}`));
		const [tooMany] = planFromPicked(many, LIMITS);
		expect(tooMany?.ok === false && tooMany.error).toMatch(
			/more than 50 items/,
		);
		const [big] = planFromPicked(
			Array.from({ length: 6 }, (_, i) => picked(`b/f${i}`, "x".repeat(900))),
			LIMITS,
		);
		expect(big?.ok === false && big.error).toMatch(/holds more than/);
	});

	it("does not take files that came without a folder", () => {
		const [r] = planFromPicked([new File(["x"], "loose.txt")], LIMITS);
		expect(r?.ok).toBe(false);
	});
});

// Fake FileSystemEntry trees, as a drop gives them: readEntries returns a few at a time.
type Spec = string | { [name: string]: Spec };
function entryOf(name: string, spec: Spec, batch = 2): FileSystemEntry {
	if (typeof spec === "string") {
		return {
			name,
			isFile: true,
			isDirectory: false,
			file: (ok: (f: File) => void) => ok(new File([spec], name)),
		} as unknown as FileSystemEntry;
	}
	const children = Object.entries(spec).map(([n, s]) => entryOf(n, s, batch));
	return {
		name,
		isFile: false,
		isDirectory: true,
		createReader: () => {
			let at = 0;
			return {
				readEntries: (ok: (e: FileSystemEntry[]) => void) => {
					const out = children.slice(at, at + batch);
					at += batch;
					ok(out);
				},
			};
		},
	} as unknown as FileSystemEntry;
}

describe("planFromEntry (a folder dropped on the list)", () => {
	it("reads every entry even when the browser hands them over a few at a time, and keeps empty folders", async () => {
		const root = entryOf("site", {
			"index.html": "<p>",
			css: { "a.css": "a", "b.css": "bb" },
			empty: {},
			js: { lib: { "x.js": "xxx" }, "y.js": "y" },
		}) as FileSystemDirectoryEntry;
		const r = await planFromEntry(root, LIMITS);
		if (!r.ok) throw new Error(r.error);
		expect(names(r.plan).sort()).toEqual(
			[
				"site/",
				"site/index.html",
				"site/css/",
				"site/css/a.css",
				"site/css/b.css",
				"site/empty/",
				"site/js/",
				"site/js/lib/",
				"site/js/lib/x.js",
				"site/js/y.js",
			].sort(),
		);
		expect([r.plan.files, r.plan.dirs, r.plan.bytes]).toEqual([
			5,
			5,
			3 + 1 + 2 + 3 + 1,
		]);
		const seen = new Set<string>();
		for (const item of r.plan.items) {
			const parent = item.segments.slice(0, -1).join("/");
			if (parent) expect(seen.has(parent)).toBe(true);
			if (item.dir) seen.add(item.segments.join("/"));
		}
	});

	it("stops at the first limit it hits and says which", async () => {
		const wide = Object.fromEntries(
			Array.from({ length: 80 }, (_, i) => [`f${i}`, "x"]),
		);
		const r = await planFromEntry(
			entryOf("wide", wide) as FileSystemDirectoryEntry,
			LIMITS,
		);
		expect(r.ok === false && r.error).toMatch(/more than 50 items/);
		const deep = await planFromEntry(
			entryOf("d", {
				a: { b: { c: { d: { e: "x" } } } },
			}) as FileSystemDirectoryEntry,
			LIMITS,
		);
		expect(deep.ok === false && deep.error).toMatch(/nested more than 4/);
	});

	it("refuses a hostile name inside, and a file that cannot be read", async () => {
		const bad = await planFromEntry(
			entryOf("t", { "a\nb": "x" }) as FileSystemDirectoryEntry,
			LIMITS,
		);
		expect(bad.ok).toBe(false);
		const unreadable = {
			name: "u",
			isFile: false,
			isDirectory: true,
			createReader: () => ({
				readEntries: (_ok: unknown, fail: (e: Error) => void) =>
					fail(new Error("denied")),
			}),
		} as unknown as FileSystemDirectoryEntry;
		const r = await planFromEntry(unreadable, LIMITS);
		expect(r.ok === false && r.error).toMatch(/could not be read/);
	});
});
