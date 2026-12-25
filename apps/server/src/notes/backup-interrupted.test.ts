import {
	cpSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { afterAll, afterEach, beforeAll, expect, test, vi } from "vitest";
import {
	closeAll,
	drive,
	failure,
	held,
	never,
	resetShare,
	share,
} from "../../test/faulty-share.js";
import {
	type BackupDeps,
	type BackupWriter,
	createBackupWriter,
} from "./backup.js";
import type { NoteTreeNode } from "./ports.js";

vi.mock("node:fs/promises", async (original) =>
	(await import("../../test/faulty-share.js")).faulty(await original()),
);

const DEADLINE_MS = 8000;

let nodes: NoteTreeNode[] = [];
let bodies = new Map<string, string>();
let gone = new Set<string>();
let dir = "";

const node = (
	id: string,
	title: string,
	extra: Partial<NoteTreeNode> = {},
): NoteTreeNode => ({
	id,
	parentId: null,
	kind: "page",
	title,
	trashedAt: null,
	updatedAt: 1,
	...extra,
});
let now = 0;
function make(root: string, extra: Partial<BackupDeps> = {}): BackupWriter {
	return createBackupWriter({
		tree: {
			nodes: () => nodes,
			get: (id) => nodes.find((n) => n.id === id) ?? null,
		},
		content: {
			slateJson: async (id) => [
				{ type: "p", children: [{ text: bodies.get(id) ?? id }] },
			],
		},
		files: { lookup: () => null },
		root: async () => ({ kind: "nas", root, share: "nas1" }),
		deleted: { has: (id) => gone.has(id) },
		clock: () => {
			now += 1000;
			return now;
		},
		timers: { set: () => 0, clear: () => {} },
		fileDeadlineMs: DEADLINE_MS,
		...extra,
	});
}
const files = (root: string, at = root): string[] =>
	readdirSync(at, { withFileTypes: true }).flatMap((e) => {
		const path = join(at, e.name);
		if (e.isDirectory()) return files(root, path);
		return e.name.startsWith(".neo-") ? [] : [relative(root, path)];
	});

beforeAll(() => {
	dir = mkdtempSync(join(tmpdir(), "neo-notes-interrupted-"));
});
afterEach(async () => {
	resetShare();
	await closeAll();
	vi.useRealTimers();
});
afterAll(() => {
	rmSync(dir, { recursive: true, force: true });
});

// One run with everything a run can do, interrupted at every file call it makes, in every way a share fails. Afterwards,
// with the share back, every page has its one up-to-date copy, and what was only on the share is still there.
type Fault = {
	mode: "late" | "stuck" | "restart" | "error";
	answers: boolean;
};
// with a call that does not come back, the share answers when asked, or not
const FAULTS: Fault[] = [
	{ mode: "late", answers: true },
	{ mode: "late", answers: false },
	{ mode: "stuck", answers: true },
	{ mode: "stuck", answers: false },
	{ mode: "restart", answers: false },
	{ mode: "error", answers: true },
];
/** The errors of a broken share, one after the other over the calls. */
const ERRORS = ["EIO", "ESTALE", "EACCES"];

/** A page in a folder that is renamed: only the folder is named to the writer, the page is found by where its file is. */
const inside = () =>
	node("page00000008", "Inside", { parentId: "folder000002" });

function changes() {
	nodes = [
		node("folder000001", "Folder", { kind: "folder" }),
		node("folder000002", "New", { kind: "folder" }),
		inside(),
		node("page00000001", "Alpha", { updatedAt: 2 }),
		// two that swap their names
		node("page00000002", "Gamma", { updatedAt: 2 }),
		node("page00000003", "Beta", { updatedAt: 2 }),
		node("page00000006", "Zeta", { parentId: "folder000001", updatedAt: 2 }),
		node("page00000007", "Eta"),
	];
	bodies = new Map([["page00000001", "alpha, edited"]]);
	gone = new Set(["page00000004"]);
}
const CHANGED = [
	...[1, 2, 3, 4, 5, 6, 7].map((n) => `page0000000${n}`),
	"folder000002",
];
const EXPECTED: Record<string, [string, string]> = {
	"Alpha.json": ["page00000001", "alpha, edited"],
	"Beta.json": ["page00000003", "page00000003"],
	"Eta.json": ["page00000007", "page00000007"],
	"Folder/Zeta.json": ["page00000006", "page00000006"],
	"Gamma.json": ["page00000002", "page00000002"],
	"New/Inside.json": ["page00000008", "page00000008"],
};
const HAND_MADE = "written by hand on the share";

test("runs interrupted at any call, by any fault, lose no page", async () => {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	// the share as it is before the changes
	const template = join(dir, "template");
	mkdirSync(template);
	nodes = [
		...["Alpha", "Beta", "Gamma", "Delta", "Epsilon", "Zeta"].map((t, i) =>
			node(`page0000000${i + 1}`, t),
		),
		node("folder000002", "Old", { kind: "folder" }),
		inside(),
	];
	const first = make(template);
	for (const n of nodes) first.schedule(n.id);
	await drive(first.flushAll(), DEADLINE_MS);
	writeFileSync(join(template, "Eta.json"), HAND_MADE);

	let serial = 0;
	const fresh = (from: string) => {
		const root = join(dir, `run${++serial}`);
		cpSync(from, root, { recursive: true });
		return root;
	};

	/** One interrupted run and its recovery. Returns how many calls the run made. */
	async function scenario(at: number, fault: Fault | null): Promise<number> {
		changes();
		resetShare();
		let root = fresh(template);
		let count = 0;
		let release: (() => Promise<void>) | undefined;
		share.fault = (call) => {
			if (call.op === "statfs")
				return fault?.answers === false ? never() : undefined;
			// no real flush to the disk: nothing here is about power cuts, and it is most of the time on some machines
			if (count++ !== at || !fault)
				return call.op === "handle.sync" ? Promise.resolve() : undefined;
			if (fault.mode === "error")
				return Promise.reject(failure(ERRORS[at % ERRORS.length] as string));
			const h = held(call);
			release = h.release;
			return h.promise;
		};
		let writer = make(root);
		for (const id of CHANGED) writer.schedule(id);
		await drive(writer.flushAll(), DEADLINE_MS);
		const made = count;
		const what = `call ${at}, ${fault?.mode}, answers ${fault?.answers}`;

		if (fault?.mode === "stuck") {
			await drive(writer.flushAll(), DEADLINE_MS);
			await drive(writer.flushAll(), DEADLINE_MS);
		}
		if (fault?.mode === "restart") {
			// neod starts again, on the share as the dead process left it
			share.fault = null;
			root = fresh(root);
			writer = make(root);
			writer.scheduleAll();
		} else {
			await release?.();
			share.fault = null;
		}
		for (let i = 0; i < 4 && writer.status().pending > 0; i++)
			await drive(writer.flushAll(), DEADLINE_MS);

		expect(writer.status(), what).toMatchObject({
			pending: 0,
			lastError: null,
		});
		const all = files(root);
		expect(all.filter((f) => !f.startsWith(".")).sort(), what).toEqual(
			Object.keys(EXPECTED),
		);
		for (const [file, [id, text]] of Object.entries(EXPECTED)) {
			const page = JSON.parse(readFileSync(join(root, file), "utf8"));
			const parts = file.replace(/\.json$/, "").split("/");
			// the content, and the title and folders as they are now
			expect(
				[
					page.id,
					page.content[0].children[0].text,
					[
						...page.ancestors.map((a: { title: string }) => a.title),
						page.title,
					],
				],
				what,
			).toEqual([id, text, parts]);
		}
		expect(
			all.filter((f) => f.startsWith(".tmp/mv-")),
			what,
		).toEqual([]);
		const kept = all
			.filter((f) => f.startsWith(".orphaned/"))
			.map((f) => readFileSync(join(root, f), "utf8"));
		// the file nobody but its author knows, and the copy of the page the database does not know
		expect(kept, what).toContain(HAND_MADE);
		expect(
			kept.some((text) => text.includes('"page00000005"')),
			what,
		).toBe(true);
		rmSync(root, { recursive: true, force: true });
		await closeAll();
		return made;
	}

	const calls = await scenario(-1, null);
	expect(calls).toBeGreaterThan(60);
	for (let at = 0; at < calls; at++)
		for (const fault of FAULTS) await scenario(at, fault);
}, 120_000);

test("calls that hang, counted over an hour, never pass three, and everything is backed up afterwards", async () => {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	const root = join(dir, "hour");
	mkdirSync(root);
	nodes = Array.from({ length: 30 }, (_, i) =>
		node(`page${String(i + 1).padStart(8, "0")}`, `Page ${i + 1}`),
	);
	bodies = new Map();
	let time = 0;
	// the writer's own timers, so that it retries by itself
	const writer = make(root, { clock: () => time, timers: undefined });
	/** The calls that are out, with the time each one comes back. */
	let out: { release: () => Promise<void>; at: number }[] = [];
	let hung = 0;
	let most = 0;
	// the share answers when asked, but no call on a file of a page ever does in time
	share.fault = (call) => {
		if (!/Page \d+\.json$|\.tmp\/bk-/.test(call.path)) return undefined;
		const h = held(call);
		hung++;
		out.push({ release: h.release, at: time + 10 * 60_000 });
		most = Math.max(most, out.length);
		return h.promise;
	};
	const settle = async () => {
		for (let idle = 0; idle < 4; idle = share.busy === 0 ? idle + 1 : 0)
			await new Promise((resolve) => setImmediate(resolve));
	};
	for (let second = 0; second < 3600; second += 5) {
		time += 5000;
		if (second % 30 === 0) {
			const id = nodes[(second / 30) % 30]?.id as string;
			bodies.set(id, `edit at ${second}`);
			writer.schedule(id);
		}
		for (const call of out.filter((c) => c.at <= time)) {
			out = out.filter((c) => c !== call);
			await call.release().catch(() => {});
		}
		await vi.advanceTimersByTimeAsync(5000);
		await settle();
	}
	expect(most).toBe(3);
	// it went on trying as calls came back: more than the first three
	expect(hung).toBeGreaterThan(6);
	share.fault = null;
	for (const call of out) await call.release().catch(() => {});
	for (let i = 0; i < 4 && writer.status().pending > 0; i++)
		await drive(writer.flushAll(), DEADLINE_MS);
	writer.stop();
	expect(writer.status()).toMatchObject({ pending: 0, lastError: null });
	for (const [id, text] of bodies) {
		const title = nodes.find((n) => n.id === id)?.title;
		expect(readFileSync(join(root, `${title}.json`), "utf8")).toContain(text);
	}
}, 120_000);
