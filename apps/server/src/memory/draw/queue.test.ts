import { join } from "node:path";
import { MemoryDrawSettings, type MemoryRow } from "@neo/shared";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
	memoryAnswer,
	memoryDevice,
	memoryGrant,
	memoryPending,
	memoryProject,
	memorySession,
} from "../../db/schema.js";
import { createFacts, type Facts } from "../facts/store.js";
import { installationHash, installed } from "../installation.js";
import { createFactKeys } from "../keys.js";
import { createRawStore, type RawSession } from "../raw-store.js";
import {
	filesBelow,
	makeStorage,
	NOW,
	row,
	type StorageHarness,
} from "../test-support.js";
import type { DrawFail, DrawModel } from "./model.js";
import { createPending } from "./pending.js";
import { createDrawQueue } from "./queue.js";
import { readDrawSettings, writeDrawSettings } from "./settings.js";
import type { DrawCall, DrawnFact } from "./types.js";

// A fake model and made-up rows only.

const MIN = 60_000;
const HOUR = 60 * MIN;

let h: StorageHarness;
beforeEach(async () => {
	h = await makeStorage();
});
afterEach(async () => {
	await h.cleanup();
});

/** One fact per message of the owner, quoting it. */
const quoting = (call: DrawCall): DrawnFact[] =>
	call.rows
		.filter((r) => r.who === "owner")
		.map((r) => ({
			kind: "decision",
			text: r.text,
			quote: r.text,
			row: r.number,
			replaces: null,
		}));

function setup() {
	const raw = createRawStore({ db: h.db, keys: h.keys, places: h.places });
	const facts = createFacts({
		db: h.db,
		keys: createFactKeys(h.secrets),
		clock: h.clock,
	});
	const state = {
		ready: "ready" as ReturnType<DrawModel["ready"]>,
		fail: null as DrawFail | null,
		/** Stands for the API key in use. */
		key: "one",
		affords: true,
		/** Rows that hold this cost more than is left of the month. */
		dear: "zz-nothing",
		answer: quoting,
		gone: new Set<string>(),
		open: true,
		/** Run while the model "thinks". */
		during: async () => {},
		/** Run once before a second try of a request, which the real model asks about again. */
		retry: null as null | (() => void),
	};
	const calls: DrawCall[] = [];
	const model: DrawModel = {
		ready: () => state.ready,
		keyed: () => state.ready !== "no-key",
		keyTag: () => state.key,
		affords: (calls) =>
			state.affords &&
			!calls.some((c) => c.rows.some((r) => r.text.includes(state.dear))),
		async draw(call, still) {
			// as the real one does: asked right before anything goes
			if (!still()) return { ok: false, code: "held" };
			calls.push(call);
			// what the request goes out with
			const { model: name } = readDrawSettings(h.db);
			const key = state.key;
			await state.during();
			if (state.retry) {
				state.retry();
				state.retry = null;
				if (!still()) return { ok: false, code: "held" };
			}
			if (state.fail === "retention")
				return { ok: false, code: state.fail, model: name, key };
			return state.fail
				? { ok: false, code: state.fail }
				: { ok: true, facts: state.answer(call) };
		},
	};
	const logged: unknown[] = [];
	const wrapped: Facts = { ...facts };
	const pending = createPending({
		db: h.db,
		keys: createFactKeys(h.secrets),
		dir: join(h.dir, "memory-pending"),
		clock: h.clock,
	});
	const queue = createDrawQueue({
		db: h.db,
		raw,
		facts: wrapped,
		model,
		clock: h.clock,
		open: () => state.open,
		pending,
		deleted: () => ({ projects: new Set<string>(), sessions: state.gone }),
		log: (message, detail) => void logged.push({ message, detail }),
	});
	writeDrawSettings(h.db, MemoryDrawSettings.parse({ on: true }), NOW - HOUR);

	/** A stored session with a Yes, as the device route leaves it. */
	async function session(
		projectId: string,
		rows: MemoryRow[],
		over: { interactive?: boolean; answer?: "yes" | "no" | "facts" } = {},
	) {
		const made = h.session(projectId);
		h.db
			.insert(memoryAnswer)
			.values({
				projectId,
				deviceId: "dev1",
				localId: `${projectId}-folder`,
				answer: over.answer ?? "yes",
			})
			.onConflictDoNothing()
			.run();
		await send(made, rows, over.interactive);
		return made;
	}
	async function send(to: RawSession, rows: MemoryRow[], interactive = true) {
		await raw.append(to, rows);
		queue.delivered(to.id, interactive);
	}
	const quiet = async () => {
		h.now.value += 20 * MIN;
		await queue.tick();
	};
	const all = () =>
		facts.list({ projects: null, everywhere: true }).facts.reverse();
	const texts = () => all().map((f) => f.text);
	return {
		queue,
		facts,
		wrapped,
		state,
		calls,
		session,
		send,
		quiet,
		texts,
		all,
		logged,
		pending,
	};
}

/** The computer of `dev1` is connected once more, and answers as given for folders it had. */
function connectedAgain(answers: Record<string, "no" | "facts">) {
	const installation = installationHash("0".repeat(32));
	h.db
		.insert(memoryDevice)
		.values({
			id: "again",
			name: "laptop",
			platform: "linux",
			tokenId: "tok-again",
			createdAt: NOW,
		})
		.run();
	installed(h.db, "dev1", installation);
	installed(h.db, "again", installation);
	for (const [localId, answer] of Object.entries(answers)) {
		h.db
			.insert(memoryProject)
			.values({ id: `new-${localId}`, name: "demo", createdAt: NOW })
			.run();
		h.db
			.insert(memoryAnswer)
			.values({
				projectId: `new-${localId}`,
				deviceId: "again",
				localId,
				answer,
				decidedAt: NOW + 1,
			})
			.run();
	}
}

const said = (uuid: string, text: string, at = NOW): MemoryRow => ({
	...row(uuid, text),
	typed: true,
	at,
});

describe("when a session is drawn", () => {
	test("not before 20 quiet minutes", async () => {
		const s = setup();
		await s.session("p1", [said("u1", "We deploy with make release")]);
		h.now.value += 20 * MIN - 1;
		await s.queue.tick();
		expect(s.calls).toEqual([]);
		h.now.value += 1;
		await s.queue.tick();
		expect(s.calls).toHaveLength(1);
		expect(s.texts()).toEqual(["We deploy with make release"]);
		await s.quiet();
		expect(s.calls).toHaveLength(1);
	});

	test("facts carry session, row number, computer and time, and are said", async () => {
		const s = setup();
		const made = await s.session("p1", [
			{ ...said("u1", "ok"), kind: "answer" },
			said("u2", "We deploy with make release", NOW - 5),
		]);
		await s.quiet();
		expect(s.all()).toMatchObject([
			{
				project: "p1",
				origin: "session",
				level: "said",
				quote: "We deploy with make release",
				happenedAt: NOW - 5,
				source: {
					type: "session",
					session: made.id,
					number: 2,
					device: "dev1",
					stored: true,
				},
			},
		]);
	});

	test("a session that goes on is drawn from where it was", async () => {
		const s = setup();
		const made = await s.session("p1", [said("u1", "Use port 8080 here")]);
		await s.quiet();
		await s.send(made, [said("u2", "Use tabs in this project", NOW + 1)]);
		await s.queue.tick();
		expect(s.calls).toHaveLength(1);
		await s.quiet();
		expect(s.calls[1]?.rows.map((r) => r.number)).toEqual([2]);
		// the second call knows what the first found
		expect(s.calls[1]?.known).toEqual([
			{ n: 1, kind: "decision", text: "Use port 8080 here" },
		]);
		expect(s.texts()).toHaveLength(2);
	});

	test("a drawing never takes the place of what was said: both stay, for the owner to see", async () => {
		const s = setup();
		const made = await s.session("p1", [said("u1", "Use port 8080 here")]);
		await s.quiet();
		s.state.answer = (call) =>
			quoting(call).map((f) => ({ ...f, replaces: 1 }));
		await s.send(made, [said("u2", "Use port 9090 from now on", NOW + 1)]);
		await s.quiet();
		const all = s.all();
		expect(all.map((f) => [f.text, f.state])).toEqual([
			["Use port 8080 here", "current"],
			["Use port 9090 from now on", "current"],
		]);
		expect(all[1]?.contradicts).toBe(all[0]?.id);
	});

	test("a session nobody typed in gives guesses only, also when a later delivery says otherwise", async () => {
		const s = setup();
		const made = await s.session("p1", [said("u1", "Use port 8080 here")], {
			interactive: false,
		});
		await s.send(made, [said("u2", "Use tabs in this project")]);
		s.state.answer = (call) =>
			call.rows.map((r) => ({
				kind: "decision",
				text: r.text,
				quote: r.text,
				row: r.number,
				replaces: null,
			}));
		await s.quiet();
		expect(s.all().map((f) => f.level)).toEqual(["seen", "seen"]);
	});

	test("only reads are marked as drawn without a call", async () => {
		const s = setup();
		await s.session("p1", [{ ...row("u1", ""), kind: "read", file: "a.ts" }]);
		await s.quiet();
		expect(s.calls).toEqual([]);
		expect(s.queue.status().waiting).toBe(0);
	});

	test("the newest session first", async () => {
		const s = setup();
		await s.session("p1", [said("u1", "An older sentence here", NOW - 100)]);
		await s.session("p2", [said("u1", "A newer sentence here")]);
		await s.quiet();
		expect(s.calls.map((c) => c.rows[0]?.text)).toEqual([
			"A newer sentence here",
			"An older sentence here",
		]);
	});
});

describe("what is not drawn", () => {
	test("without a key, switched off or over the limit nothing is called and nothing is marked done", async () => {
		const s = setup();
		await s.session("p1", [said("u1", "We deploy with make release")]);
		for (const ready of ["no-key", "off", "limit"] as const) {
			s.state.ready = ready;
			await s.quiet();
			expect(s.calls).toEqual([]);
		}
		s.state.ready = "ready";
		s.state.affords = false;
		await s.quiet();
		expect(s.calls).toEqual([]);
		expect(s.queue.status()).toMatchObject({ waiting: 1, setAside: 0 });
		s.state.affords = true;
		await s.queue.tick();
		expect(s.texts()).toHaveLength(1);
	});

	test("a session that no longer fits the limit does not hold up the others", async () => {
		const s = setup();
		s.state.dear = "costly";
		await s.session("p1", [
			said("u1", "We deploy with make release", NOW - 100),
		]);
		await s.session("p2", [said("u1", "A costly sentence to draw")]);
		await s.quiet();
		expect(s.texts()).toEqual(["We deploy with make release"]);
		expect(s.queue.status()).toMatchObject({ waiting: 1, overLimit: true });
		s.state.dear = "zz-nothing";
		await s.queue.tick();
		expect(s.texts()).toHaveLength(2);
		expect(s.queue.status().overLimit).toBe(false);
	});

	test("a call that finds no key or no room counts no attempt", async () => {
		const s = setup();
		await s.session("p1", [said("u1", "We deploy with make release")]);
		for (const fail of ["no-key", "limit", "off"] as const) {
			s.state.fail = fail;
			for (let i = 0; i < 5; i++) await s.quiet();
		}
		expect(s.queue.status()).toMatchObject({ setAside: 0, failing: false });
		s.state.fail = null;
		await s.quiet();
		expect(s.texts()).toHaveLength(1);
	});

	test("while neod may not trust its list of deletions nothing is drawn", async () => {
		const s = setup();
		await s.session("p1", [said("u1", "We deploy with make release")]);
		s.state.open = false;
		await s.quiet();
		expect(s.calls).toEqual([]);
	});

	test("sessions from before the switch wait; older takes one project's", async () => {
		const s = setup();
		const before = NOW - 2 * HOUR;
		await s.session("p1", [said("u1", "An older sentence here", before)]);
		await s.session("p2", [said("u1", "Another older sentence", before)]);
		await s.quiet();
		expect(s.calls).toEqual([]);
		expect(s.queue.status().waiting).toBe(0);
		const estimate = await s.queue.estimate("p1");
		expect(estimate.sessions).toBe(1);
		expect(estimate.estimatedUsd).toBeGreaterThan(0);
		expect(estimate.atMostUsd).toBeGreaterThanOrEqual(estimate.estimatedUsd);
		expect(s.calls).toEqual([]);
		expect(s.queue.older("p1")).toBe(1);
		await s.queue.tick();
		expect(s.texts()).toEqual(["An older sentence here"]);
		expect((await s.queue.estimate("p1")).sessions).toBe(0);
	});

	test("older sessions cannot be asked for while drawing is off", async () => {
		const s = setup();
		writeDrawSettings(h.db, MemoryDrawSettings.parse({}), NOW);
		await s.session("p1", [said("u1", "An older sentence here")]);
		expect(() => s.queue.older("p1")).toThrow(/Draw facts/);
		await s.quiet();
		expect(s.calls).toEqual([]);
	});

	test("a blocked project and a computer whose answer is no longer yes are left out", async () => {
		const s = setup();
		await s.session("p1", [said("u1", "Sentence of a blocked one")]);
		await s.session("p2", [said("u1", "Sentence of a refused one")], {
			answer: "no",
		});
		await s.session("p3", [said("u1", "Sentence of an only facts one")], {
			answer: "facts",
		});
		await s.session("p4", [said("u1", "Sentence that is fine here")]);
		h.db
			.update(memoryProject)
			.set({ blocked: true })
			.where(eq(memoryProject.id, "p1"))
			.run();
		h.db.insert(memoryAnswer).values({
			projectId: "p5",
			deviceId: "dev1",
			localId: "none",
			answer: "yes",
		});
		await s.quiet();
		expect(s.texts()).toEqual(["Sentence that is fine here"]);
	});

	test("an answer taken back while the model reads stores nothing", async () => {
		const s = setup();
		await s.session("p1", [said("u1", "We deploy with make release")]);
		s.state.during = async () => {
			h.db.update(memoryAnswer).set({ answer: "no" }).run();
		};
		await s.quiet();
		expect(s.texts()).toEqual([]);
	});

	test("once the computer, connected again, says No or Only facts, nothing it sent before is drawn", async () => {
		const s = setup();
		await s.session("p1", [said("u1", "Sentence of the refused one")]);
		await s.session("p2", [said("u1", "Sentence of the only facts one")]);
		await s.session("p3", [said("u1", "Sentence that is fine here")]);
		connectedAgain({ "p1-folder": "no", "p2-folder": "facts" });
		await s.quiet();
		expect(s.texts()).toEqual(["Sentence that is fine here"]);
		expect(s.calls).toHaveLength(1);
	});

	test("a session deleted while the model reads stores nothing", async () => {
		const s = setup();
		const made = await s.session("p1", [said("u1", "We deploy with make")]);
		s.state.during = async () => {
			// noted, the row not yet gone
			s.state.gone.add(made.id);
		};
		await s.quiet();
		expect(s.texts()).toEqual([]);
		s.state.gone.clear();
		s.state.during = async () => {
			h.db.delete(memorySession).where(eq(memorySession.id, made.id)).run();
		};
		await s.quiet();
		expect(s.texts()).toEqual([]);
	});
});

describe("only-facts sessions that wait", () => {
	const DAY = 24 * HOUR;
	/** Rows of a folder answered Only facts, as the device route leaves them. */
	async function wait(
		s: ReturnType<typeof setup>,
		rows: MemoryRow[],
		project = "p1",
	) {
		h.db
			.insert(memoryProject)
			.values({ id: project, name: "demo", createdAt: NOW })
			.onConflictDoNothing()
			.run();
		h.db
			.insert(memoryDevice)
			.values({
				id: "dev1",
				name: "laptop",
				platform: "linux",
				tokenId: "tok1",
				createdAt: NOW,
			})
			.onConflictDoNothing()
			.run();
		h.db
			.insert(memoryAnswer)
			.values({
				projectId: project,
				deviceId: "dev1",
				localId: `${project}-folder`,
				answer: "facts",
			})
			.onConflictDoNothing()
			.run();
		await s.pending.append(
			{ project, device: "dev1", external: "claude-1", interactive: true },
			rows,
		);
		return h.db.select().from(memoryPending).all().at(-1)?.id as string;
	}
	const waitingFiles = () => filesBelow(join(h.dir, "memory-pending"));

	/** Long enough for four calls. */
	const long = () =>
		Array.from({ length: 9 }, (_, i) =>
			said(`u${i}`, `${i} ${"the shed door sticks ".repeat(2_400)}`),
		);

	test("refused for data retention: the text still goes after its day, and Try now says why", async () => {
		const s = setup();
		writeDrawSettings(
			h.db,
			MemoryDrawSettings.parse({ on: true, model: "claude-opus-5-6" }),
			NOW - HOUR,
		);
		const id = await wait(s, [said("u1", "We deploy with make release")]);
		s.state.fail = "retention";
		await s.quiet();
		expect(s.calls).toHaveLength(1);
		// the owner asked: it is tried, and the refusal is said
		await expect(s.queue.tryNow(id)).rejects.toThrow(
			"Opus 5.6 needs Anthropic to keep what you send for 30 days",
		);
		expect(s.calls).toHaveLength(2);
		h.now.value += DAY;
		await s.queue.tick();
		expect(s.queue.status()).toMatchObject({ waiting: 0, lost: 1 });
		expect(await waitingFiles()).toEqual([]);
	});

	test("a long one is drawn in four calls", async () => {
		const s = setup();
		await wait(s, long());
		await s.quiet();
		expect(s.calls).toHaveLength(4);
		expect(s.all().length).toBeGreaterThan(0);
	});

	test.each([
		["the answer is No", () => h.db.update(memoryAnswer).set({ answer: "no" })],
		[
			"the project is blocked",
			() => h.db.update(memoryProject).set({ blocked: true }),
		],
		["the project is deleted", () => h.db.delete(memoryProject)],
		["the waiting text is deleted", () => h.db.delete(memoryPending)],
	])("no further call goes once %s", async (_, change) => {
		const s = setup();
		await wait(s, long());
		s.state.during = async () => void change().run();
		await s.quiet();
		expect(s.calls).toHaveLength(1);
		expect(s.all()).toEqual([]);
	});

	test("are drawn after 20 quiet minutes, keep no quote, and then nothing is left", async () => {
		const s = setup();
		const id = await wait(s, [said("u1", "We deploy with make release")]);
		h.now.value += 20 * MIN - 1;
		await s.queue.tick();
		expect(s.calls).toEqual([]);
		h.now.value += 1;
		await s.queue.tick();
		expect(s.all()).toMatchObject([
			{
				level: "said",
				quote: null,
				source: { type: "session", session: id, stored: false, number: 1 },
			},
		]);
		expect(await waitingFiles()).toEqual([]);
		expect(s.pending.lost()).toBe(0);
	});

	test("go after 24 hours, drawn or not, and are counted", async () => {
		const s = setup();
		await wait(s, [said("u1", "We deploy with make release")]);
		s.state.fail = "api";
		for (const hours of [1, 2, 9, 11]) {
			h.now.value += hours * HOUR;
			await s.queue.tick();
		}
		expect(await waitingFiles()).toHaveLength(1);
		h.now.value += HOUR;
		await s.queue.tick();
		expect(await waitingFiles()).toEqual([]);
		expect(s.pending.lost()).toBe(1);
		expect(s.queue.status()).toMatchObject({ lost: 1, waiting: 0 });
	});

	test("go at once when the key is gone", async () => {
		const s = setup();
		await wait(s, [said("u1", "We deploy with make release")]);
		s.state.ready = "no-key";
		await s.queue.tick();
		expect(await waitingFiles()).toEqual([]);
		expect(s.calls).toEqual([]);
		expect(s.pending.lost()).toBe(1);
	});

	test("go when the computer, connected again, says No", async () => {
		const s = setup();
		await wait(s, [said("u1", "Sentence of the first one")], "p1");
		connectedAgain({ "p1-folder": "no" });
		await s.queue.tick();
		expect(await waitingFiles()).toEqual([]);
		expect(s.calls).toEqual([]);
	});

	test("go when the answer is no longer Only facts or the project is blocked", async () => {
		const s = setup();
		await wait(s, [said("u1", "Sentence of the first one")], "p1");
		await wait(s, [said("u1", "Sentence of the second one")], "p2");
		h.db
			.update(memoryAnswer)
			.set({ answer: "no" })
			.where(eq(memoryAnswer.projectId, "p1"))
			.run();
		h.db
			.update(memoryProject)
			.set({ blocked: true })
			.where(eq(memoryProject.id, "p2"))
			.run();
		await s.queue.tick();
		expect(await waitingFiles()).toEqual([]);
		expect(s.pending.lost()).toBe(2);
		expect(s.calls).toEqual([]);
	});

	test("wait while the limit is reached or drawing is off", async () => {
		const s = setup();
		await wait(s, [said("u1", "We deploy with make release")]);
		for (const ready of ["limit", "off"] as const) {
			s.state.ready = ready;
			await s.quiet();
		}
		expect(await waitingFiles()).toHaveLength(1);
		expect(s.calls).toEqual([]);
	});

	test("an answer taken back while the model reads stores nothing and deletes the text", async () => {
		const s = setup();
		await wait(s, [said("u1", "We deploy with make release")]);
		s.state.during = async () => {
			h.db.update(memoryAnswer).set({ answer: "no" }).run();
		};
		await s.quiet();
		expect(s.texts()).toEqual([]);
		expect(await waitingFiles()).toEqual([]);
	});

	test("rows that arrive while the model reads are drawn next", async () => {
		const s = setup();
		await wait(s, [said("u1", "We deploy with make release")]);
		s.state.during = async () => {
			s.state.during = async () => {};
			await s.pending.append(
				{
					project: "p1",
					device: "dev1",
					external: "claude-1",
					interactive: true,
				},
				[said("u2", "Use tabs in this project", h.now.value)],
			);
		};
		await s.quiet();
		expect(s.texts()).toEqual(["We deploy with make release"]);
		expect(await waitingFiles()).toHaveLength(1);
		await s.quiet();
		expect(s.texts()).toHaveLength(2);
		expect(await waitingFiles()).toEqual([]);
	});

	test("try now draws without waiting, also after it was set aside", async () => {
		const s = setup();
		const id = await wait(s, [said("u1", "We deploy with make release")]);
		s.state.fail = "invalid";
		for (const wait of [20 * MIN, 5 * MIN, HOUR, 6 * HOUR]) {
			h.now.value += wait;
			await s.queue.tick();
		}
		expect(s.queue.pendingList()).toMatchObject([
			{ id, project: "p1", rows: 1, setAside: true },
		]);
		expect(s.queue.status()).toMatchObject({ setAside: 1, waiting: 0 });
		s.state.fail = null;
		await s.queue.tryNow(id);
		expect(s.texts()).toHaveLength(1);
		expect(s.queue.pendingList()).toEqual([]);
	});

	test("try now says why it cannot", async () => {
		const s = setup();
		const id = await wait(s, [said("u1", "We deploy with make release")]);
		s.state.ready = "limit";
		await expect(s.queue.tryNow(id)).rejects.toThrow(/limit/);
		s.state.ready = "off";
		await expect(s.queue.tryNow(id)).rejects.toThrow(/Draw facts/);
		await expect(s.queue.tryNow("nothing")).rejects.toThrow(/No such/);
		expect(s.calls).toEqual([]);
	});

	test("a large one is drawn without waiting", async () => {
		const s = setup();
		await wait(s, [said("u1", "We deploy with make release")]);
		h.db
			.update(memoryPending)
			.set({ bytes: 8 * 1024 * 1024 })
			.run();
		await s.queue.tick();
		expect(s.texts()).toHaveLength(1);
	});

	test("after 30 days nothing of it is left in the database", async () => {
		const s = setup();
		await wait(s, [said("u1", "We deploy with make release")]);
		await s.quiet();
		h.now.value += 31 * DAY;
		await s.queue.tick();
		expect(h.db.select().from(memoryPending).all()).toEqual([]);
	});
});

describe("failures", () => {
	test("a failing session is tried after 5 minutes, 1 hour and 6 hours, then set aside", async () => {
		const s = setup();
		const made = await s.session("p1", [said("u1", "We deploy with make")]);
		s.state.fail = "invalid";
		h.now.value += 20 * MIN;
		const tries = async (wait: number) => {
			const before = s.calls.length;
			h.now.value += wait - 1;
			await s.queue.tick();
			expect(s.calls.length).toBe(before);
			h.now.value += 1;
			await s.queue.tick();
			expect(s.calls.length).toBe(before + 1);
		};
		await s.queue.tick();
		await tries(5 * MIN);
		await tries(HOUR);
		// three in a row: a pause over all sessions, shorter than the next wait
		expect(s.queue.status().failing).toBe(true);
		await tries(6 * HOUR);
		h.now.value += 100 * HOUR;
		await s.queue.tick();
		expect(s.calls).toHaveLength(4);
		expect(s.queue.status()).toMatchObject({ setAside: 1, waiting: 0 });
		expect(s.queue.setAside()).toMatchObject([
			{ session: made.id, project: "p1" },
		]);
		s.state.fail = null;
		s.queue.retry(made.id);
		await s.queue.tick();
		expect(s.texts()).toHaveLength(1);
		expect(s.queue.status()).toMatchObject({ setAside: 0, failing: false });
	});

	test("one bad session does not block the next", async () => {
		const s = setup();
		await s.session("p1", [said("u1", "An older sentence here", NOW - 100)]);
		await s.session("p2", [said("u1", "A bad sentence here")]);
		s.state.during = async () => {
			s.state.fail = s.calls.at(-1)?.rows[0]?.text.startsWith("A bad")
				? "cut"
				: null;
		};
		await s.quiet();
		expect(s.texts()).toEqual(["An older sentence here"]);
		expect(s.queue.status().lastAt).toBe(h.now.value);
	});

	test("three failures in a row stop all drawing for an hour", async () => {
		const s = setup();
		for (const id of ["p1", "p2", "p3", "p4"])
			await s.session(id, [said("u1", `A sentence of ${id} here`)]);
		s.state.fail = "api";
		await s.quiet();
		expect(s.calls).toHaveLength(3);
		expect(s.queue.status().failing).toBe(true);
		s.state.fail = null;
		h.now.value += HOUR - 1;
		await s.queue.tick();
		expect(s.calls).toHaveLength(3);
		h.now.value += 1;
		await s.queue.tick();
		expect(s.texts()).toHaveLength(4);
	});

	const opus = (model: "claude-opus-5-6" | "claude-sonnet-5-6") =>
		writeDrawSettings(
			h.db,
			MemoryDrawSettings.parse({ on: true, model }),
			NOW - HOUR,
		);

	test("refused for data retention: no quick tries, one a day, and no session is set aside", async () => {
		const s = setup();
		opus("claude-opus-5-6");
		for (const id of ["p1", "p2", "p3", "p4"])
			await s.session(id, [said("u1", `A sentence of ${id} here`)]);
		s.state.fail = "retention";
		await s.quiet();
		expect(s.calls).toHaveLength(1);
		const refusedAt = h.now.value;
		expect(s.queue.status()).toMatchObject({
			waiting: 4,
			setAside: 0,
			failing: false,
			refusedUntil: refusedAt + 24 * HOUR,
		});
		h.now.value += 24 * HOUR - 1;
		await s.queue.tick();
		expect(s.calls).toHaveLength(1);
		h.now.value += 1;
		await s.queue.tick();
		expect(s.calls).toHaveLength(2);
		for (let day = 0; day < 5; day++) {
			h.now.value += 24 * HOUR;
			await s.queue.tick();
		}
		expect(s.calls).toHaveLength(7);
		expect(s.queue.status()).toMatchObject({ waiting: 4, setAside: 0 });
	});

	test("refused for data retention: another model is tried at once", async () => {
		const s = setup();
		opus("claude-opus-5-6");
		await s.session("p1", [said("u1", "We deploy with make")]);
		s.state.fail = "retention";
		await s.quiet();
		await s.queue.tick();
		expect(s.calls).toHaveLength(1);
		opus("claude-sonnet-5-6");
		s.state.fail = null;
		await s.queue.tick();
		expect(s.texts()).toHaveLength(1);
		expect(s.queue.status().refusedUntil).toBeNull();
	});

	test("a refusal counts for the model that was called, not for one picked while it was out", async () => {
		const s = setup();
		opus("claude-opus-5-6");
		await s.session("p1", [said("u1", "We deploy with make")]);
		s.state.fail = "retention";
		s.state.during = async () => {
			opus("claude-sonnet-5-6");
		};
		await s.quiet();
		expect(s.queue.status().refusedUntil).toBeNull();
		s.state.fail = null;
		s.state.during = async () => {};
		await s.queue.tick();
		expect(s.texts()).toHaveLength(1);
	});

	test("a refusal is forgotten when the key changes", async () => {
		const s = setup();
		opus("claude-opus-5-6");
		await s.session("p1", [said("u1", "We deploy with make")]);
		s.state.fail = "retention";
		await s.quiet();
		await s.queue.tick();
		expect(s.calls).toHaveLength(1);
		s.state.key = "two";
		s.state.fail = null;
		await s.queue.tick();
		expect(s.texts()).toHaveLength(1);
	});

	test("a crash after the model's answer and before the facts are in draws again and stores no double", async () => {
		const s = setup();
		await s.session("p1", [
			said("u1", "We deploy with make release"),
			said("u2", "Use tabs in this project"),
		]);
		let added = 0;
		s.wrapped.add = (input) => {
			if (++added === 2) throw new Error("zz power cut");
			return s.facts.add(input);
		};
		await s.quiet();
		expect(s.texts()).toEqual([]);
		h.now.value += 5 * MIN;
		await s.queue.tick();
		expect(s.texts()).toHaveLength(2);
		expect(JSON.stringify(s.logged)).not.toContain("zz");
		expect(JSON.stringify(s.logged)).not.toContain("make release");
	});
});

describe("what a call is told is already known", () => {
	test("in a project two computers are in: only what the sending one may see", async () => {
		const s = setup();
		const made = await s.session("p1", [row("u1", "the gate is green")]);
		h.db
			.insert(memoryDevice)
			.values({
				id: "dev2",
				name: "tower",
				platform: "linux",
				tokenId: "tok2",
				createdAt: NOW,
			})
			.onConflictDoNothing()
			.run();
		h.db
			.insert(memoryAnswer)
			.values({
				projectId: "p1",
				deviceId: "dev2",
				localId: "claimed",
				answer: "yes",
			})
			.run();
		const fact = (text: string, device: string) =>
			s.facts.add({
				project: "p1",
				kind: "decision",
				text,
				level: "said",
				origin: "command",
				source: { type: "none", device },
				happenedAt: NOW,
			});
		fact("the tower's own note", "dev2");
		const sender = h.db.select().from(memorySession).get()?.deviceId as string;
		expect(made.id).toBeTruthy();
		await s.quiet();
		expect(sender).toBe("dev1");
		expect(s.calls[0]?.known).toEqual([]);
	});

	/** Another computer in p1 that answered this, one folder each. dev1 may see what others sent. */
	function other(
		device: string,
		answers: ("yes" | "facts" | "no" | "later")[],
	) {
		h.db
			.insert(memoryDevice)
			.values({
				id: device,
				name: device,
				platform: "linux",
				tokenId: `tok-${device}`,
				createdAt: NOW,
			})
			.run();
		for (const [i, answer] of answers.entries())
			h.db
				.insert(memoryAnswer)
				.values({
					projectId: "p1",
					deviceId: device,
					localId: `${device}-${i}`,
					answer,
				})
				.run();
		h.db
			.insert(memoryGrant)
			.values({ deviceId: "dev1", projectId: "p1" })
			.onConflictDoNothing()
			.run();
	}
	const stored = (
		s: ReturnType<typeof setup>,
		text: string,
		device?: string,
		at = NOW,
	) =>
		s.facts.add({
			project: "p1",
			kind: "decision",
			text,
			level: "said",
			origin: "command",
			source: { type: "none", ...(device ? { device } : {}) },
			happenedAt: at,
		});

	test("a fact of a computer that no longer says yes or only facts is left out; the owner's stays", async () => {
		const s = setup();
		await s.session("p1", [row("u1", "the gate is green")]);
		other("says-yes", ["yes"]);
		other("says-facts", ["facts"]);
		other("says-no", ["no"]);
		other("says-later", ["later"]);
		other("says-both", ["yes", "no"]);
		other("says-nothing", []);
		for (const device of [
			"says-yes",
			"says-facts",
			"says-no",
			"says-later",
			"says-both",
			"says-nothing",
		])
			stored(s, `the computer that ${device}`, device);
		stored(s, "typed in neod");

		await s.quiet();

		expect(s.calls[0]?.known.map((fact) => fact.text).sort()).toEqual([
			"the computer that says-facts",
			"the computer that says-yes",
			"typed in neod",
		]);
		// numbered as sent: what a call says it replaces is looked up by this number
		expect(s.calls[0]?.known.map((fact) => fact.n)).toEqual([1, 2, 3]);
	});

	/** Long enough for two calls. */
	const pieces = () =>
		Array.from({ length: 3 }, (_, i) =>
			said(`u${i}`, `${i} ${"the shed door sticks ".repeat(2_400)}`),
		);
	/** Three facts neod only noticed, numbered 1 to 3 as they are sent. */
	const noticed = (s: ReturnType<typeof setup>) =>
		["the gate opens inward", "the key hangs in the hall", "no water in frost"]
			.map((text, i) =>
				s.facts.add({
					project: "p1",
					kind: "decision",
					text,
					level: "guess",
					origin: "session",
					source: { type: "none" },
					happenedAt: NOW - (i + 1) * HOUR,
				}),
			)
			.map((added) => added.fact?.id as string);
	const sentAs = (call: DrawCall | undefined) =>
		call?.known.map((fact) => [fact.n, fact.text]);

	test("what is deleted between two calls is in no later one, and a number still names the same fact", async () => {
		const s = setup();
		await s.session("p1", pieces());
		const [gate, key, water] = noticed(s) as [string, string, string];
		s.state.during = async () => {
			if (s.calls.length === 1) s.facts.delete([gate]);
		};
		s.state.answer = (call) =>
			s.calls.length === 1
				? []
				: [
						{
							kind: "decision",
							text: "frost does not matter for the water",
							quote: null,
							row: call.rows[0]?.number as number,
							replaces: 3,
						},
					];

		await s.quiet();

		expect(s.calls).toHaveLength(2);
		expect(sentAs(s.calls[0])).toHaveLength(3);
		expect(JSON.stringify(s.calls[1])).not.toContain("the gate opens inward");
		expect(sentAs(s.calls[1])).toEqual([
			[2, "the key hangs in the hall"],
			[3, "no water in frost"],
		]);
		expect(s.facts.get(water)?.fact.state).toBe("replaced");
		expect(s.facts.get(key)?.fact.state).toBe("current");
	});

	test("what is deleted before a second try is not in it", async () => {
		const s = setup();
		await s.session("p1", [row("u1", "the gate is green")]);
		const [gate] = noticed(s) as [string, string, string];
		s.state.retry = () => s.facts.delete([gate]);

		await s.quiet();

		expect(s.calls).toHaveLength(2);
		expect(JSON.stringify(s.calls[1])).not.toContain("the gate opens inward");
		expect(sentAs(s.calls[1])).toHaveLength(2);
	});

	test("what is marked wrong between two calls goes out of the later one too", async () => {
		const s = setup();
		await s.session("p1", pieces());
		const [gate] = noticed(s) as [string, string, string];
		s.state.during = async () => {
			if (s.calls.length === 1) s.facts.markWrong([gate]);
		};
		await s.quiet();
		expect(sentAs(s.calls[1])?.map(([n]) => n)).toEqual([2, 3]);
	});

	test("facts that stay home take none of the places of the others", async () => {
		const s = setup();
		await s.session("p1", [row("u1", "the gate is green")]);
		other("says-no", ["no"]);
		stored(s, "typed in neod long ago", undefined, NOW - HOUR);
		for (let i = 0; i < 250; i++) stored(s, `kept at home ${i}`, "says-no");

		await s.quiet();

		expect(s.calls[0]?.known.map((fact) => fact.text)).toEqual([
			"typed in neod long ago",
		]);
	});
});
