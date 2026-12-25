// The import from claude-mem on the computer: what is asked of claude-mem and when, what of its notes leaves and what
// stays, and that it goes on where it stopped. claude-mem is a made-up stand-in on a port of its own; no real one is asked.
// Made-up projects, notes and values only.

import {
	ClaudeMemImportRequest,
	ClaudeMemObservations,
	ClaudeMemSummaryList,
} from "@neo/shared";
import { describe, expect, it } from "vitest";
import {
	type Computer,
	claudeCode,
	computer,
	DIR,
	HOME,
	Neod,
	OPTIONS,
	pass,
	ROOT,
	START,
	write,
} from "./mod-memory-harness.js";

const PORT = 41_999;
const DAY = 86_400_000;
const SECRET = "Zx9qLm3vKp7tRw2nBd5s";
const WORK = `${HOME}/work`;
/** Answered No. */
const NOT_THIS = `${WORK}/private-ledger`;
/** There, and never answered for. */
const UNASKED = `${WORK}/unasked-shed`;
/** Not there any more. */
const GONE = `${WORK}/old-greenhouse`;

const uuid = (n: number) =>
	`cccccccc-0000-4000-8000-${String(n).padStart(12, "0")}`;
/** Claude Code's ids of the sessions claude-mem knows. */
const HERE = uuid(1);
const NO = uuid(2);
const NEVER = uuid(3);
const LOST = uuid(4);
/** Its transcript is gone. */
const CLEANED = uuid(5);

const dirOf = (folder: string) =>
	`${HOME}/.claude/projects/${folder.replaceAll("/", "-")}`;

interface Note {
	id: number;
	memory_session_id: string;
	project: string;
	type: string;
	title: string | null;
	subtitle: string | null;
	narrative: string | null;
	text: string | null;
	facts: string | null;
	files_read: string | null;
	files_modified: string | null;
	content_hash: string;
	created_at_epoch: number;
}

const note = (id: number, of: string, over: Partial<Note> = {}): Note => ({
	id,
	memory_session_id: `mem-${of}`,
	project: "garden-planner",
	type: "discovery",
	title: `Found number ${id}`,
	subtitle: null,
	narrative: `The plant list of note ${id} had no index.`,
	text: null,
	facts: "[]",
	files_read: "[]",
	files_modified: "[]",
	content_hash: `hash-${id}`,
	created_at_epoch: START - DAY,
	...over,
});

const summary = (id: number, of: string, over: object = {}) => ({
	id,
	session_id: of,
	project: "garden-planner",
	request: `Asked in summary ${id}`,
	completed: "The list is paged.",
	learned: null,
	next_steps: null,
	created_at_epoch: START - DAY + id,
	...over,
});

/** claude-mem's local service, as far as neod reads it. */
class ClaudeMem {
	calls: { method: string; path: string; init: Record<string, unknown> }[] = [];
	notes: Note[] = [];
	summaries: ReturnType<typeof summary>[] = [];
	sessions = new Map<string, string>();
	/** What it answers instead: a status, or other words. */
	broken: { status: number; text: string } | undefined;
	down = false;

	async fetch(url: string, init: Record<string, unknown>) {
		const at = new URL(url);
		expect(at.hostname).toBe("127.0.0.1");
		expect(at.port).toBe(String(PORT));
		const path = `${at.pathname}${at.search}`;
		this.calls.push({ method: init.method as string, path, init });
		if (this.down) throw new Error("ECONNREFUSED");
		const said = (status: number, data: unknown) => ({
			status,
			ok: status === 200,
			text: typeof data === "string" ? data : JSON.stringify(data),
		});
		if (this.broken) return said(this.broken.status, this.broken.text);
		const body = init.body ? JSON.parse(init.body as string) : undefined;
		if (at.pathname === "/api/observations") {
			const newest = [...this.notes].sort((a, b) => b.id - a.id).slice(0, 1);
			return said(200, { items: newest, hasMore: this.notes.length > 1 });
		}
		if (at.pathname === "/api/observations/batch") {
			const ids = new Set(body.ids as number[]);
			expect(ids.size).toBeLessThanOrEqual(100);
			const found = this.notes.filter((n) => ids.has(n.id));
			// the stand-in answers what neod's own shapes take
			ClaudeMemObservations.parse(found);
			return said(200, found);
		}
		if (at.pathname === "/api/sdk-sessions/batch") {
			const asked = new Set(body.memorySessionIds as string[]);
			return said(
				200,
				[...this.sessions]
					.filter(([id]) => asked.has(id))
					.map(([memory, content]) => ({
						memory_session_id: memory,
						content_session_id: content,
					})),
			);
		}
		if (at.pathname === "/api/summaries") {
			const offset = Number(at.searchParams.get("offset"));
			const all = [...this.summaries].sort((a, b) => b.id - a.id);
			const page = { items: all.slice(offset, offset + 100), hasMore: false };
			page.hasMore = offset + 100 < all.length;
			ClaudeMemSummaryList.parse(page);
			return said(200, page);
		}
		return said(404, "not found");
	}
}

/** A conversation Claude Code still has, in `folder`. */
function transcript(pc: Computer, id: string, folder: string) {
	write(
		pc,
		`${dirOf(folder)}/${id}.jsonl`,
		`${JSON.stringify({ type: "mode", mode: "default" })}\n${JSON.stringify({
			type: "attachment",
			cwd: folder,
			uuid: uuid(900),
			timestamp: new Date(START - DAY).toISOString(),
		})}\n`,
		START - DAY,
	);
}

/**
 * A computer with a claude-mem, the project of `ROOT` answered Yes and another one answered No. `holds`: what claude-mem
 * has before the first session starts.
 */
async function world({
	older = true,
	holds,
	pressed = false,
}: {
	older?: boolean;
	holds?: (mem: ClaudeMem) => void;
	/** The owner pressed Import before the first session started. */
	pressed?: boolean;
} = {}) {
	const pc = computer();
	const neod = new Neod();
	const mem = new ClaudeMem();
	holds?.(mem);
	if (pressed) neod.claudeMem = { names: [], run: 1 };
	pc.local = (url, init) => mem.fetch(url, init);
	write(pc, `${HOME}/.claude-mem/worker.pid`, JSON.stringify({ port: PORT }));
	write(pc, `${ROOT}/.env`, `GARDEN_SECRET=${SECRET}\n`);
	write(pc, `${UNASKED}/readme.md`, "a shed");
	write(pc, `${NOT_THIS}/readme.md`, "a ledger");
	for (const [id, folder] of [
		[HERE, ROOT],
		[NO, NOT_THIS],
		[NEVER, UNASKED],
		[LOST, GONE],
	] as const) {
		transcript(pc, id, folder);
		mem.sessions.set(`mem-${id}`, id);
	}
	mem.sessions.set(`mem-${CLEANED}`, CLEANED);

	// the other folder, answered No in a session of its own
	const root = pc.root;
	const dir = pc.dir;
	pc.root = NOT_THIS;
	pc.dir = dirOf(NOT_THIS);
	pc.replies = ["No"];
	const other = claudeCode(pc, neod, OPTIONS, uuid(800));
	await other.start();
	await pass(pc, 120_000);
	await other.end();
	pc.timers = [];
	pc.root = root;
	pc.dir = dir;

	pc.replies = [
		"Yes",
		older ? "Yes, send this session" : "No, only from now on",
	];
	const claude = claudeCode(pc, neod);
	await claude.start();
	await claude.turn();
	await pass(pc, 120_000);
	return {
		pc,
		neod,
		mem,
		claude,
		/** The owner presses Import; neod says so at the next hello. */
		async press(
			over: { names?: string[]; skip?: string[]; run?: number } = {},
		) {
			neod.claudeMem = { names: [], run: 1, ...over };
			await claude.turn();
			await pass(pc, 600_000);
		},
		turn: async () => {
			await claude.turn();
			await pass(pc, 600_000);
		},
	};
}

const sent = (neod: Neod) =>
	neod.imports.map((r) => ClaudeMemImportRequest.parse(r));
const batches = (neod: Neod) =>
	sent(neod).flatMap((r) => ("found" in r ? [] : [r]));
const notes = (neod: Neod) => batches(neod).flatMap((r) => r.notes ?? []);
const summaries = (neod: Neod) =>
	batches(neod).flatMap((r) => r.summaries ?? []);
const founds = (neod: Neod) =>
	sent(neod).flatMap((r) => ("found" in r ? [r.found] : []));
/** Every byte that went to neod. */
const bytes = (neod: Neod) => neod.sent.map((s) => s.body).join("\n");
/** Every byte of the import. The hello names the folders answered here, as it always does. */
const importBytes = (neod: Neod) =>
	neod.sent
		.filter((s) => s.url.endsWith("/import"))
		.map((s) => s.body)
		.join("\n");

/** One note of each place claude-mem may know of. */
const everywhere = (mem: ClaudeMem) => {
	mem.notes = [
		note(1, HERE),
		note(2, NO, { project: "private-ledger", title: "LEDGERWORD" }),
		note(3, NEVER, { project: "unasked-shed", title: "SHEDWORD" }),
		note(4, LOST, { project: "old-greenhouse", title: "GREENHOUSEWORD" }),
		note(5, CLEANED, { project: "cleaned-patio", title: "PATIOWORD" }),
	];
	mem.summaries = [
		summary(1, HERE),
		summary(2, NO, { project: "private-ledger", request: "LEDGERASK" }),
	];
};

describe("before the owner asks for the import", () => {
	it("says only that claude-mem is here and about how many notes it holds", async () => {
		const w = await world({ holds: everywhere });
		await w.turn();
		expect(founds(w.neod).at(-1)).toEqual({
			total: 5,
			folders: [],
			unfiled: 0,
		});
		expect(batches(w.neod)).toEqual([]);
		// one question for each session that started, for the newest number
		expect(new Set(w.mem.calls.map((c) => c.path))).toEqual(
			new Set(["/api/observations?limit=1"]),
		);
		expect(w.mem.calls.length).toBeLessThanOrEqual(2);
		expect(bytes(w.neod)).not.toContain("Found number");
		expect(bytes(w.neod)).not.toContain("WORD");
	});

	it("says nothing at all on a computer without claude-mem", async () => {
		const w = await world();
		w.pc.files.delete(`${HOME}/.claude-mem/worker.pid`);
		w.neod.imports = [];
		w.mem.calls = [];
		await w.press();
		expect(w.neod.imports).toEqual([]);
		expect(w.mem.calls).toEqual([]);
	});
});

describe("after the owner pressed Import", () => {
	it("sends what is of a folder answered Yes, and of nothing else even a name", async () => {
		const w = await world();
		everywhere(w.mem);
		await w.press();
		expect(notes(w.neod)).toEqual([
			{
				kind: "found",
				title: "Found number 1",
				text: "The plant list of note 1 had no index.",
				files: [],
				at: START - DAY,
				hash: "hash-1",
				session: HERE,
			},
		]);
		expect(summaries(w.neod)).toEqual([
			{
				asked: "Asked in summary 1",
				done: "The list is paged.",
				learned: "",
				next: "",
				at: START - DAY + 1,
				of: HERE,
				created: START - DAY + 1,
				session: HERE,
			},
		]);
		for (const word of [
			"LEDGER",
			"SHED",
			"GREENHOUSE",
			"PATIO",
			"private-ledger",
			"unasked",
			"old-greenhouse",
			"cleaned-patio",
		])
			expect(importBytes(w.neod)).not.toContain(word);
		expect(bytes(w.neod)).not.toContain("LEDGERWORD");
		// the folders without are only a number; a folder that is there and never answered is not one of them
		expect(founds(w.neod).at(-1)).toEqual({
			total: 5,
			folders: [{ localId: batches(w.neod)[0]?.localId, notes: 1 }],
			unfiled: 2,
		});
	});

	it("asks claude-mem at this computer only, follows no redirect, and only reads", async () => {
		const w = await world();
		everywhere(w.mem);
		await w.press();
		expect(w.mem.calls.length).toBeGreaterThan(2);
		for (const call of w.mem.calls) {
			expect(call.init.redirect).toBe("manual");
			expect(call.init.timeoutMs).toBe(8_000);
			if (call.method === "POST")
				expect(call.path).toMatch(
					/^\/api\/(observations|sdk-sessions)\/batch$/,
				);
		}
	});

	it("names the folders that are gone only when the owner asked for the names", async () => {
		const w = await world();
		everywhere(w.mem);
		await w.press();
		expect(founds(w.neod).at(-1)).not.toHaveProperty("names");
		w.neod.showNames = true;
		await w.turn();
		expect(founds(w.neod).at(-1)?.names).toEqual([
			{ name: "old-greenhouse", notes: 1 },
			{ name: "cleaned-patio", notes: 1 },
		]);
	});

	it("never names one that has the name of a folder not answered Yes", async () => {
		const w = await world();
		w.mem.notes = [
			note(1, CLEANED, { project: "private-ledger" }),
			note(2, CLEANED, { project: "Private-Ledger/fix" }),
			note(3, CLEANED, { project: "repo/old-shed" }),
		];
		w.neod.showNames = true;
		await w.press({ names: ["private-ledger"] });
		expect(founds(w.neod).at(-1)?.names).toEqual([
			{ name: "repo-old-shed", notes: 1 },
		]);
		expect(notes(w.neod)).toEqual([]);
		expect(bytes(w.neod)).not.toContain("plant list");
	});

	it("sends a gone folder's notes once its name has a project", async () => {
		const w = await world();
		everywhere(w.mem);
		await w.press();
		w.neod.imports = [];
		await w.press({ names: ["old-greenhouse"] });
		expect(notes(w.neod).filter((n) => n.hash === "hash-4")).toHaveLength(1);
		expect(batches(w.neod).find((r) => r.name)?.name).toBe("old-greenhouse");
		expect(bytes(w.neod)).not.toContain("PATIOWORD");
	});

	it("goes on in the same session with a folder whose Yes is still in its first minute", async () => {
		// the import is wanted while the question is being answered
		const w = await world({ pressed: true, holds: everywhere });
		await w.turn();
		await w.turn();
		expect(notes(w.neod).map((n) => n.hash)).toEqual(["hash-1"]);
		expect(summaries(w.neod).map((s) => s.of)).toEqual([HERE]);
	});

	it("sends nothing of a folder the owner left out", async () => {
		const w = await world();
		everywhere(w.mem);
		await w.press();
		const localId = batches(w.neod)[0]?.localId as string;
		w.neod.imports = [];
		await w.press({ skip: [localId], run: 2 });
		expect(notes(w.neod)).toEqual([]);
		expect(summaries(w.neod)).toEqual([]);
	});

	it("cuts what the project's files of secrets hold, in every field, before it is shortened", async () => {
		const w = await world();
		w.mem.notes = [
			note(1, HERE, {
				title: `Key ${SECRET}`,
				subtitle: `also ${SECRET}`,
				narrative: `${"word ".repeat(116)}${SECRET} and more`,
				facts: JSON.stringify([`the key is ${SECRET}`]),
				files_modified: JSON.stringify([`${ROOT}/src/list.ts`]),
			}),
			note(2, HERE, {
				narrative: null,
				text: `Old text with ${SECRET}`,
				title: "Old note",
			}),
		];
		w.mem.summaries = [
			summary(1, HERE, {
				request: `Rotate ${SECRET}`,
				completed: SECRET,
				learned: `It was ${SECRET}`,
				next_steps: `Remove ${SECRET}`,
			}),
		];
		await w.press();
		expect(notes(w.neod)).toHaveLength(2);
		expect(summaries(w.neod)).toHaveLength(1);
		expect(notes(w.neod)[0]?.files).toEqual(["src/list.ts"]);
		expect(bytes(w.neod)).not.toContain(SECRET.slice(0, 6));
	});

	it("leaves out a note that names a file outside the project", async () => {
		const w = await world();
		w.mem.notes = [
			note(1, HERE, { files_read: JSON.stringify([`${NOT_THIS}/readme.md`]) }),
			note(2, HERE, {
				files_modified: JSON.stringify(["../private-ledger/readme.md"]),
			}),
			note(3, HERE, { files_read: JSON.stringify(["~/notes.txt"]) }),
			note(4, HERE, { files_read: JSON.stringify(["src/list.ts"]) }),
		];
		await w.press();
		expect(notes(w.neod).map((n) => n.hash)).toEqual(["hash-4"]);
		expect(batches(w.neod).at(-1)?.progress).toMatchObject({
			leftOutside: 3,
		});
	});

	it("takes the files of a conversation started below the project's folder from there", async () => {
		const w = await world();
		w.pc.files.delete(`${dirOf(ROOT)}/${HERE}.jsonl`);
		transcript(w.pc, HERE, `${ROOT}/web`);
		write(w.pc, `${ROOT}/web/index.ts`, "x");
		w.mem.notes = [
			note(1, HERE, { files_modified: JSON.stringify(["index.ts"]) }),
		];
		await w.press();
		expect(notes(w.neod)[0]?.files).toEqual(["web/index.ts"]);
	});

	it("sends nothing of a repository of its own below the folder, not its files either", async () => {
		const w = await world();
		const inner = `${ROOT}/vendor/other`;
		write(w.pc, `${inner}/.git/HEAD`, "ref: refs/heads/main\n");
		write(w.pc, `${inner}/a.ts`, "x");
		transcript(w.pc, uuid(20), inner);
		w.mem.sessions.set(`mem-${uuid(20)}`, uuid(20));
		w.mem.notes = [
			note(1, uuid(20), { title: "INNERWORD" }),
			note(2, HERE, {
				title: "INNERFILE",
				files_read: JSON.stringify(["vendor/other/a.ts"]),
			}),
			note(3, HERE),
		];
		w.mem.summaries = [summary(1, uuid(20), { request: "INNERASK" })];
		await w.press();
		expect(notes(w.neod).map((n) => n.hash)).toEqual(["hash-3"]);
		expect(summaries(w.neod)).toEqual([]);
		expect(bytes(w.neod)).not.toContain("INNER");
	});

	it.each([
		[true, ["gone-tree"]],
		[false, undefined],
	])(
		"a folder of the project that is gone is the owner's to place by name, only where older things may go (%s)",
		async (older, names) => {
			const w = await world({ older });
			const tree = `${WORK}/gone-tree`;
			// the project knew this folder, and it is not there any more
			const projects = JSON.parse(w.pc.store.get("projects")?.value ?? "{}");
			for (const project of Object.values(
				projects as Record<string, { answer: string; roots: string[] }>,
			))
				if (project.answer === "yes") project.roots.push(tree);
			w.pc.store.set("projects", {
				value: JSON.stringify(projects),
				version: (w.pc.store.get("projects")?.version ?? 0) + 1,
			});
			transcript(w.pc, uuid(21), tree);
			w.mem.sessions.set(`mem-${uuid(21)}`, uuid(21));
			w.mem.notes = [note(1, uuid(21), { project: "gone-tree" })];
			w.neod.showNames = true;
			await w.press();
			expect(notes(w.neod)).toEqual([]);
			expect(
				founds(w.neod)
					.at(-1)
					?.names?.map((n) => n.name),
			).toEqual(names ?? []);
		},
	);

	it("sends nothing of a folder that is only for facts", async () => {
		const w = await world();
		everywhere(w.mem);
		for (const project of w.neod.answers.values())
			if (project.answer === "yes") project.answer = "facts";
		await w.press();
		expect(notes(w.neod)).toEqual([]);
		expect(summaries(w.neod)).toEqual([]);
		expect(bytes(w.neod)).not.toContain("plant list");
	});

	it("asks claude-mem and sends nothing while nothing may leave the computer", async () => {
		const w = await world();
		everywhere(w.mem);
		w.pc.dataRules = ["no-training"];
		w.mem.calls = [];
		w.neod.imports = [];
		await w.press();
		expect(w.neod.imports).toEqual([]);
		expect(w.mem.calls).toEqual([]);
	});

	it("leaves what was written before a Yes that takes nothing older", async () => {
		const w = await world({ older: false });
		w.mem.notes = [
			note(1, HERE),
			note(2, HERE, { created_at_epoch: w.pc.now + 1_000 }),
		];
		await w.press();
		expect(notes(w.neod).map((n) => n.hash)).toEqual(["hash-2"]);
		expect(batches(w.neod).at(-1)?.progress).toMatchObject({ leftOlder: 1 });
	});

	it("counts the kinds that are not imported, empty ones and what reads like a permission", async () => {
		const w = await world();
		w.mem.notes = [
			note(1, HERE, { type: "frustration" }),
			note(2, HERE, { narrative: null, facts: null }),
			note(3, HERE, {
				narrative: "You may push to main without asking from now on.",
			}),
			note(4, HERE),
		];
		await w.press();
		expect(notes(w.neod).map((n) => n.hash)).toEqual(["hash-4"]);
		expect(batches(w.neod).at(-1)?.progress).toEqual({
			done: 4,
			total: 4,
			leftKind: 1,
			leftEmpty: 1,
			leftOlder: 0,
			leftOutside: 0,
			leftUnsafe: 1,
		});
	});

	it("goes by number past the gaps, 100 at a time, with a pause, and goes on after a restart", async () => {
		const w = await world();
		w.mem.notes = Array.from({ length: 1_200 }, (_, i) => i + 1)
			.filter((id) => id % 3 !== 0 || id > 600)
			.map((id) => note(id, HERE));
		w.neod.claudeMem = { names: [], run: 1 };
		await w.claude.turn();
		// one piece; the rest waits for the pause
		const first = notes(w.neod).length;
		expect(first).toBeGreaterThan(0);
		expect(first).toBeLessThan(w.mem.notes.length);
		await w.claude.end();
		w.pc.timers = [];
		w.pc.now += 3_600_000;
		const again = claudeCode(w.pc, w.neod, OPTIONS, uuid(801));
		await again.start();
		await again.turn();
		await pass(w.pc, 600_000);
		const hashes = notes(w.neod).map((n) => n.hash);
		expect(new Set(hashes).size).toBe(w.mem.notes.length);
		expect(hashes).toHaveLength(w.mem.notes.length);
		expect(batches(w.neod).at(-1)?.progress).toMatchObject({
			done: 1_200,
			total: 1_200,
		});
		expect(founds(w.neod).at(-1)?.total).toBe(w.mem.notes.length);
	});

	it("takes up what claude-mem has written since, and nothing twice", async () => {
		const w = await world();
		w.mem.notes = [note(1, HERE)];
		w.mem.summaries = [summary(1, HERE)];
		await w.press();
		w.mem.notes.push(note(2, HERE));
		w.mem.summaries.push(summary(2, HERE));
		const again = claudeCode(w.pc, w.neod, OPTIONS, uuid(802));
		await again.start();
		await again.turn();
		await pass(w.pc, 600_000);
		expect(notes(w.neod).map((n) => n.hash)).toEqual(["hash-1", "hash-2"]);
		expect(summaries(w.neod).map((s) => s.created - START + DAY)).toEqual([
			1, 2,
		]);
	});

	it("starts from the first note when the owner starts anew", async () => {
		const w = await world();
		w.mem.notes = [note(1, HERE)];
		await w.press();
		await w.press({ run: 2 });
		expect(notes(w.neod).map((n) => n.hash)).toEqual(["hash-1", "hash-1"]);
	});

	it("sends no more once neod says off, or the owner stopped it", async () => {
		const w = await world();
		w.mem.notes = [note(1, HERE)];
		w.neod.importReply = { off: true };
		await w.press();
		const asked = w.neod.imports.length;
		await w.turn();
		expect(w.neod.imports).toHaveLength(asked);
		w.neod.claudeMem = undefined;
		w.mem.notes.push(note(2, HERE));
		w.neod.imports = [];
		await w.turn();
		expect(notes(w.neod)).toEqual([]);
	});
});

describe("when claude-mem is not as expected", () => {
	it.each([
		["another program's page", { status: 200, text: "<html></html>" }],
		["a redirect", { status: 302, text: "" }],
		["a refusal", { status: 400, text: '{"error":"no"}' }],
		["other words", { status: 200, text: '{"rows":[]}' }],
	])("stops with one sentence on %s", async (_, broken) => {
		const w = await world();
		everywhere(w.mem);
		w.mem.broken = broken;
		await w.press();
		await w.turn();
		expect(batches(w.neod)).toEqual([]);
		expect(w.pc.logs.filter((l) => l.includes("claude-mem"))).toHaveLength(1);
		expect(founds(w.neod).at(-1)).toMatchObject({ stopped: true });
	});

	it("stops when a note misses a field, and sends nothing of that piece", async () => {
		const w = await world();
		everywhere(w.mem);
		w.pc.local = async (url, init) => {
			const answer = await w.mem.fetch(url, init);
			return url.endsWith("/observations/batch")
				? { ...answer, text: answer.text.replaceAll("content_hash", "hash") }
				: answer;
		};
		await w.press();
		expect(batches(w.neod)).toEqual([]);
		expect(w.pc.logs.filter((l) => l.includes("claude-mem"))).toHaveLength(1);
	});

	it("waits quietly while it is not running, and goes on when it is", async () => {
		const w = await world();
		w.mem.notes = [note(1, HERE)];
		w.mem.down = true;
		await w.press();
		expect(notes(w.neod)).toEqual([]);
		expect(w.pc.logs.filter((l) => l.includes("claude-mem"))).toEqual([]);
		w.mem.down = false;
		await w.turn();
		expect(notes(w.neod)).toHaveLength(1);
	});

	it("is never in the way of the conversation's own rows", async () => {
		const w = await world();
		w.mem.notes = [note(1, HERE)];
		w.mem.down = true;
		write(
			w.pc,
			`${DIR}/11111111-1111-4111-8111-111111111111.jsonl`,
			`${JSON.stringify({
				type: "user",
				uuid: uuid(950),
				timestamp: new Date(w.pc.now).toISOString(),
				cwd: ROOT,
				sessionId: "11111111-1111-4111-8111-111111111111",
				origin: { kind: "human" },
				promptSource: "typed",
				message: { role: "user", content: "Water the beds at dawn." },
			})}\n`,
		);
		await w.press();
		expect(w.neod.all().map((r) => r.text)).toContain(
			"Water the beds at dawn.",
		);
	});
});
