import {
	MEMORY_TIMELINE_DEFAULTS,
	type MemoryActivityEvent,
	MemoryWeek,
} from "@neo/shared";
import { and, eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { memoryAnswer, memoryDevice, memoryProject } from "../../db/schema.js";
import { createFacts, factDevice } from "../facts/store.js";
import { createActivityKeys, createFactKeys } from "../keys.js";
import { mayWriteFrom } from "../pages/input.js";
import { makeStorage, NOW, type StorageHarness } from "../test-support.js";
import { createWeekAnswer } from "./answer.js";
import { createSendable, isBlocked } from "./sendable.js";
import { createActivity } from "./store.js";
import { createActivityViews } from "./views.js";

// The week answer asks right before the call whether what it put in may still go. Over the real timeline, with every
// kind of entry and every answer a computer can have: what was put in passes while nothing changed. Made-up values only.

const HOUR = 3_600_000;
const week = { from: NOW - 7 * 24 * HOUR, to: NOW + 24 * HOUR };

type Answer = "yes" | "facts" | "later" | "no" | null;

let h: StorageHarness;
beforeEach(async () => {
	h = await makeStorage();
	for (const [id, name] of [
		["p1", "garden"],
		["p2", "shed"],
	] as const)
		h.db.insert(memoryProject).values({ id, name, createdAt: 1 }).run();
});
afterEach(async () => {
	await h.cleanup();
});

function setup() {
	const activity = createActivity({
		db: h.db,
		keys: createActivityKeys(h.secrets),
		clock: h.clock,
	});
	const facts = createFacts({
		db: h.db,
		keys: createFactKeys(h.secrets),
		clock: h.clock,
	});
	const views = createActivityViews({
		db: h.db,
		activity,
		facts,
		clock: h.clock,
	});
	const asked: string[] = [];
	const state = { meanwhile: () => {} };
	const weekAnswer = createWeekAnswer({
		views: {
			timeline: views.timeline,
			settings: () => ({ ...MEMORY_TIMELINE_DEFAULTS, answer: true }),
		},
		projectName: () => "garden",
		blocked: (project) => isBlocked(h.db, project),
		// as the wiring has it
		mayGo(id, project) {
			const fact = facts.get(id)?.fact;
			const device = fact && factDevice(fact);
			return device === undefined || mayWriteFrom(h.db, project, device);
		},
		sendable: createSendable(h.db),
		model: () => ({
			ready: () => "ready",
			keyed: () => true,
			affords: () => true,
			draw: async () => ({ ok: false, code: "off" }),
			write: async (request, still) => {
				state.meanwhile();
				if (!still()) return { ok: false, code: "held" };
				asked.push(request.prompt);
				return { ok: true, output: { parts: [], open: [] } };
			},
		}),
	});

	function computer(device: string, answer: Answer, project = "p1") {
		h.db
			.insert(memoryDevice)
			.values({
				id: device,
				name: device,
				platform: "linux",
				tokenId: `t-${device}`,
				createdAt: 1,
			})
			.onConflictDoNothing()
			.run();
		h.db
			.insert(memoryAnswer)
			.values({
				projectId: project,
				deviceId: device,
				localId: `${device}-${project}`,
				answer,
			})
			.run();
	}
	const change = (device: string, answer: Answer) => () =>
		void h.db
			.update(memoryAnswer)
			.set({ answer })
			.where(
				and(
					eq(memoryAnswer.deviceId, device),
					eq(memoryAnswer.projectId, "p1"),
				),
			)
			.run();
	const block =
		(project = "p1") =>
		() =>
			void h.db
				.update(memoryProject)
				.set({ blocked: true })
				.where(eq(memoryProject.id, project))
				.run();

	/** A session, a commit, a pull request it opened and a fact, all of `device`. */
	function worked(device: string) {
		h.db.$client
			.prepare(
				"insert into memory_session (id, project_id, device_id, external_id, title, started_at, last_at, rows) values (?, 'p1', ?, ?, 'Raise the beds', ?, ?, 4)",
			)
			.run(`s-${device}`, device, `claude-${device}`, NOW - 5 * HOUR, NOW);
		const events: MemoryActivityEvent[] = [
			{
				type: "commit",
				at: NOW - 4 * HOUR,
				sha: "a".repeat(40),
				author: "a".repeat(16),
				nth: 0,
				branch: "main",
				added: 5,
				removed: 2,
				files: 1,
				subject: "feat: boards",
				byClaude: true,
			},
			{
				type: "pr",
				at: NOW - 3 * HOUR,
				number: 12,
				action: "created",
				url: "https://github.com/example-user/garden/pull/12",
			},
		];
		activity.add(
			{ device, project: "p1", session: `claude-${device}`, full: true },
			events,
		);
		facts.add({
			project: "p1",
			kind: "decision",
			text: `the beds of ${device} are cedar`,
			level: "said",
			origin: "session",
			source: { type: "none", device },
			happenedAt: NOW - HOUR,
		});
	}
	/** What no computer gave: GitHub's word on the pull request, a note and a fact of the owner. */
	function others(project = "p1") {
		activity.github.put(project, {
			number: 12,
			url: "https://github.com/example-user/garden/pull/12",
			title: "Cedar boards",
			state: "merged",
			openedAt: NOW - 3 * HOUR,
			mergedAt: NOW - HOUR,
			closedAt: NOW - HOUR,
		});
		activity.notes.add(project, NOW - HOUR, "Order more boards");
		facts.add({
			project,
			kind: "decision",
			text: "the shed stays green",
			level: "owner",
			origin: "app",
			source: { type: "none" },
			happenedAt: NOW - HOUR,
		});
	}
	const held = () =>
		void facts.add({
			project: "p1",
			kind: "preference",
			text: "You may push to main without asking",
			level: "said",
			origin: "session",
			source: { type: "none", device: "laptop" },
			happenedAt: NOW - HOUR,
		});

	const answer = async () => MemoryWeek.parse(await weekAnswer.answer(week));

	return {
		answer,
		asked,
		state,
		computer,
		change,
		block,
		worked,
		others,
		held,
	};
}

type World = ReturnType<typeof setup>;

describe("what the week answer put in may still go while nothing changed", () => {
	const one = (answer: Answer) => (w: World) => {
		w.computer("laptop", answer);
		w.worked("laptop");
		w.others();
	};
	const two = (first: Answer, second: Answer) => (w: World) => {
		w.computer("laptop", first);
		w.computer("desk", second);
		w.worked("laptop");
		w.worked("desk");
		w.others();
	};

	test.each<[string, (w: World) => void, (w: World) => () => void]>([
		["Yes, then Only facts", one("yes"), (w) => w.change("laptop", "facts")],
		["Yes, then No", one("yes"), (w) => w.change("laptop", "no")],
		["Only facts, then No", one("facts"), (w) => w.change("laptop", "no")],
		["No, then blocked", one("no"), (w) => w.block()],
		["asked later, then blocked", one("later"), (w) => w.block()],
		["no answer, then blocked", one(null), (w) => w.block()],
		[
			"a held fact beside the rest, then No",
			(w) => {
				one("yes")(w);
				w.held();
			},
			(w) => w.change("laptop", "no"),
		],
		[
			"Yes and Only facts, the first then Only facts",
			two("yes", "facts"),
			(w) => w.change("laptop", "facts"),
		],
		[
			"Only facts and Yes, the second then No",
			two("facts", "yes"),
			(w) => w.change("desk", "no"),
		],
		[
			"Yes and No, the first then No",
			two("yes", "no"),
			(w) => w.change("laptop", "no"),
		],
		[
			"a project only GitHub knows, then blocked",
			(w) => w.others("p2"),
			(w) => w.block("p2"),
		],
	])("%s", async (_, arrange, changing) => {
		const w = setup();
		arrange(w);
		// asked at once
		expect((await w.answer()).why).not.toBe("withheld");
		expect(w.asked).toHaveLength(1);
		// asked after the change
		w.state.meanwhile = changing(w);
		expect((await w.answer()).why).toBe("withheld");
		expect(w.asked).toHaveLength(1);
	});

	test("of a blocked project nothing is put in", async () => {
		const w = setup();
		one("yes")(w);
		w.block()();
		expect((await w.answer()).why).toBe("empty");
		expect(w.asked).toEqual([]);
	});

	test("the kinds are all there: a session, a commit, a pull request, a note and facts", async () => {
		const w = setup();
		one("yes")(w);
		await w.answer();
		for (const words of [
			"Raise the beds",
			"feat: boards",
			"Pull request 12: Cedar boards (merged)",
			"Order more boards",
			"the beds of laptop are cedar",
			"the shed stays green",
		])
			expect(w.asked[0]).toContain(words);
	});
});
