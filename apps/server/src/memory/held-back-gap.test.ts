import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { cp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { type MemoryApp, startMemoryApp } from "../../test/memory-app.js";
import {
	answered,
	append,
	type Computer,
	claudeCode,
	computer,
	DIR,
	HOME,
	type ModelCall,
	Neod,
	OPTIONS,
	pass,
	ROOT,
	SESSION,
	settle,
	write,
} from "../claude-view/mod-memory-harness.js";

// The plugin against neod itself, not a stand-in: what a computer wrote while another connection of it said No or "Only
// facts" never reaches neod, by whatever way the hold ends. Made-up values only.

const INSTALLATION = "0123456789abcdef0123456789abcdef";
const CURRENT = `${DIR}/${SESSION}.jsonl`;
const MINUTE = 60_000;
const LONG = "Page the list of plants, twenty at a time, newest first. ".repeat(
	8,
);

let dir: string;
let dataKey: Buffer;
let app: MemoryApp;
const memoryDir = () => join(dir, "memory");
const restoredDir = () => `${memoryDir()}-restored`;
const boot = (startAt?: number) =>
	startMemoryApp(memoryDir(), {
		dbPath: join(dir, "neo.db"),
		...(startAt !== undefined && { startAt }),
		appDeps: { dataKey, memory: { dir: memoryDir() } },
	});
const stop = async () => {
	await app.h.close();
	app.h.db.$client.close();
};
beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), "neo-memory-gap-"));
	dataKey = randomBytes(32);
	app = await boot();
});
afterEach(async () => {
	await stop();
	rmSync(dir, { recursive: true, force: true });
});

/** A backup of neod as it is now: the database, and the folder of the conversations. */
async function backup() {
	const db = app.h.db.$client.serialize();
	const files = join(dir, "snapshot");
	await cp(memoryDir(), files, { recursive: true });
	return { db, files };
}

/** neod starts over the older database, later than everything before. */
async function restore(copy: Awaited<ReturnType<typeof backup>>, at: number) {
	await stop();
	const path = join(dir, "neo.db");
	await rm(`${path}-wal`, { force: true });
	await rm(`${path}-shm`, { force: true });
	await writeFile(path, copy.db);
	await cp(copy.files, restoredDir(), { recursive: true });
	app = await boot(at);
	await expect
		.poll(() => (existsSync(restoredDir()) ? readdirSync(restoredDir()) : []), {
			timeout: 20_000,
		})
		.toEqual([]);
}

const echo = (call: ModelCall) =>
	answered(
		"worth" in call.schema.properties
			? {
					worth: true,
					kind: "found",
					title: "Seen",
					text: [...new Set(call.prompt.match(/[A-Z]+_MARK\d/g))].join(" "),
					files: [],
				}
			: { asked: "Asked.", done: "Seen.", learned: "", next: "" },
	);

let serial = 0;
const uuid = () =>
	`eeeeeeee-0000-4000-8000-${String(++serial).padStart(12, "0")}`;
/** A turn that did something, told apart by `mark`, as the transcript has it. */
function work(pc: Computer, mark: string): string {
	const tool = `toolu_${uuid()}`;
	const row = (type: string, extra: object) => ({
		type,
		uuid: uuid(),
		timestamp: new Date(pc.now).toISOString(),
		cwd: ROOT,
		sessionId: SESSION,
		isSidechain: false,
		...extra,
	});
	const said = (content: object[]) =>
		row("assistant", {
			message: { id: `msg_${uuid()}`, role: "assistant", content },
		});
	return [
		row("user", {
			origin: { kind: "human" },
			promptSource: "typed",
			message: { role: "user", content: `${mark} ${LONG}` },
		}),
		said([
			{ type: "tool_use", id: tool, name: "Bash", input: { command: "ls" } },
		]),
		row("user", {
			message: {
				role: "user",
				content: [{ type: "tool_result", tool_use_id: tool, content: "ok" }],
			},
			toolUseResult: { stdout: "ok", stderr: "" },
		}),
		said([{ type: "text", text: `${mark} done. ${LONG}` }]),
	]
		.map((r) => `${JSON.stringify(r)}\n`)
		.join("");
}

interface Delivery {
	route: string;
	body: string;
	reply: { stored?: number; projects?: { heldBack?: unknown }[] };
}

/**
 * The plugin's computer, connected to neod itself, and the older connection of the same computer beside it. `byOwner`:
 * the two are one computer because the owner said so, not by the installation's id.
 */
async function world({ byOwner = false } = {}) {
	await app.confirm();
	await app.run("memory.runningNotes.set", { who: "computer" });
	const older = await app.computer(
		"laptop",
		byOwner ? undefined : INSTALLATION,
	);
	const newer = await app.computer("laptop again", INSTALLATION);
	if (byOwner)
		await app.run("memory.computers.same", {
			device: newer.device,
			as: older.device,
		});
	const pc = computer();
	pc.now = app.h.clock.now + 1000;
	pc.model = echo;
	write(pc, `${HOME}/.config/neo/installation`, `${INSTALLATION}\n`);
	const neod = new Neod();
	const delivered: Delivery[] = [];
	/** The requests neod has not answered yet: it takes real time, unlike the stand-in. */
	const open = new Set<Promise<unknown>>();
	const deliver = async (url: string, init: Record<string, unknown>) => {
		// one clock for both
		app.h.clock.now = Math.max(app.h.clock.now, pc.now);
		const route = url.split("/api/memory/device/")[1] as string;
		const body = init.body as string;
		const res = await app.h.app.inject({
			method: "POST",
			url: `/api/memory/device/${route}`,
			remoteAddress: "127.0.0.1",
			headers: {
				...(init.headers as Record<string, string>),
				"x-neo-listener": "internal",
			},
			payload: body,
		});
		delivered.push({
			route,
			body,
			reply: res.statusCode === 200 ? res.json() : {},
		});
		return {
			status: res.statusCode,
			ok: res.statusCode === 200,
			text: res.body,
		};
	};
	neod.fetch = (url, init) => {
		const request = deliver(url, init);
		open.add(request);
		void request.finally(() => open.delete(request));
		return request;
	};
	/** Time goes by at the computer, with every request answered on the way. */
	const idle = async (ms: number) => {
		for (let left = ms; left >= 0; left -= 5_000) {
			do {
				await Promise.allSettled([...open]);
				await settle();
			} while (open.size > 0);
			await pass(pc, Math.min(left, 5_000));
		}
	};
	const claude = claudeCode(pc, neod, {
		...OPTIONS,
		memory_token: newer.token,
	});
	pc.replies = ["Yes", "No, only from now on"];
	await claude.start();
	await claude.turn("answer");
	await idle(2 * MINUTE);
	/** Written to the transcript; with `turn`, the plugin hears of it. */
	const say = async (mark: string, turn = true) => {
		if (!turn) {
			pc.now += MINUTE;
			append(pc, CURRENT, work(pc, mark));
			return;
		}
		await claude.turnStart();
		append(pc, CURRENT, work(pc, mark));
		await claude.turn("answer");
		await idle(2 * MINUTE);
	};
	const localId = JSON.parse(
		delivered.find((d) => d.route === "hello")?.body ?? "{}",
	).folders[0].localId as string;
	const folder = older.folder("garden", localId);
	/** Time goes by between what is done in neod and at the computers. */
	const tick = () => {
		pc.now += MINUTE;
		app.h.clock.now = Math.max(app.h.clock.now, pc.now);
	};
	/** What neod took: the bodies it answered with a count of what it stored. */
	const taken = () =>
		delivered
			.filter((d) => d.reply.stored !== undefined)
			.map((d) => d.body)
			.join("\n");
	const projectOf = async (device: string) =>
		(
			await app.get<{ id: string; computers: { device: string }[] }[]>(
				"memory.projects.list",
			)
		).find((p) => p.computers.some((c) => c.device === device))?.id as string;
	return {
		pc,
		idle,
		claude,
		older,
		newer,
		folder,
		delivered,
		say,
		tick,
		taken,
		projectOf,
	};
}

type World = Awaited<ReturnType<typeof world>>;

const ways = {
	"the owner counts the answer of now": async (w: World) => {
		// the person says Yes again at the computer, which is then the newer word
		w.pc.replies = ["Yes"];
		await w.claude.command();
		await w.idle(2 * MINUTE);
		w.tick();
		await app.confirm();
		await app.run("memory.computers.countNow", {
			device: w.newer.device,
			project: await w.projectOf(w.newer.device),
		});
	},
	"the owner answers Yes for the other connection in neod": async (
		w: World,
	) => {
		await app.confirm();
		await app.run("memory.projects.setAnswer", {
			project: await w.projectOf(w.older.device),
			device: w.older.device,
			answer: "yes",
		});
	},
	"the other connection says Yes": async (w: World) => {
		await w.folder.answer("yes");
	},
};

/** A hold comes after the Yes, something is written under it, and it ends. */
async function keptThrough(
	w: World,
	hold: () => Promise<unknown>,
	end: () => Promise<unknown>,
) {
	await w.say("BEFORE_MARK1");
	expect(w.taken()).toContain("BEFORE_MARK1");
	w.tick();
	await hold();
	w.tick();
	// the plugin learns of the hold with its next delivery
	await w.say("HELD_MARK1");
	expect(
		w.delivered.some((d) => JSON.stringify(d.reply).includes('"heldBack"')),
	).toBe(true);
	// written while held, and nothing told the plugin since: only the Yes that starts anew keeps it here
	await w.say("HELD_MARK2", false);
	w.tick();
	const from = w.delivered.length;
	await end();
	w.tick();
	await w.idle(20 * MINUTE);
	await w.say("AFTER_MARK1");
	expect(w.taken()).toContain("AFTER_MARK1");
	expect(w.taken()).not.toContain("HELD_MARK");
	expect(
		w.delivered
			.slice(from)
			.map((d) => d.body)
			.join("\n"),
	).not.toContain("HELD_MARK");
}

describe.each(["no", "facts"] as const)("a %s after the Yes", (earlier) => {
	test.each(Object.keys(ways) as (keyof typeof ways)[])(
		"keeps what was written under it, also when the hold ends by this: %s",
		async (way) => {
			const w = await world();
			await keptThrough(
				w,
				() => w.folder.answer(earlier),
				() => ways[way](w),
			);
		},
	);

	test("keeps what was written under it, also when the owner says the two are not the same computer", async () => {
		const w = await world({ byOwner: true });
		await keptThrough(
			w,
			() => w.folder.answer(earlier),
			async () => {
				await app.confirm();
				await app.run("memory.computers.notSame", {
					device: w.newer.device,
					as: w.older.device,
				});
			},
		);
	});
});

describe("a restore of a backup from before the hold", () => {
	test("keeps what was written under a block that was lifted again while the computer was silent", async () => {
		const w = await world();
		await w.folder.answer("yes");
		const other = await w.projectOf(w.older.device);
		const block = (blocked: boolean) =>
			app.run("memory.projects.block", { project: other, blocked });
		await w.say("BEFORE_MARK1");
		expect(w.taken()).toContain("BEFORE_MARK1");
		const copy = await backup();
		w.tick();
		await block(true);
		w.tick();
		await w.say("HELD_MARK1");
		await w.say("HELD_MARK2", false);
		w.tick();
		// the computer hears nothing of the end
		await block(false);
		w.tick();
		const from = w.delivered.length;
		await restore(copy, w.pc.now + MINUTE);
		w.tick();
		await w.idle(20 * MINUTE);
		await w.say("AFTER_MARK1");
		expect(w.taken()).toContain("AFTER_MARK1");
		expect(
			w.delivered
				.slice(from)
				.map((d) => d.body)
				.join("\n"),
		).not.toContain("HELD_MARK");
	});
});

describe("No on all computers after the Yes", () => {
	test("on another project of the computer keeps what was written under it, also once lifted", async () => {
		const w = await world();
		// the folder is no repository: the older connection's Yes makes a project of its own
		await w.folder.answer("yes");
		const other = await w.projectOf(w.older.device);
		expect(other).not.toBe(await w.projectOf(w.newer.device));
		const block = (blocked: boolean) =>
			app.run("memory.projects.block", { project: other, blocked });
		await keptThrough(
			w,
			() => block(true),
			() => block(false),
		);
	});
});
