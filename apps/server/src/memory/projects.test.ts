import { randomUUID } from "node:crypto";
import type { AnswerRequest } from "@neo/shared";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
	memoryAgentFile,
	memoryAnswer,
	memoryDevice,
	memoryPage,
	memoryParagraphOff,
	memoryParagraphOrigin,
	memoryProject,
	memorySession,
} from "../db/schema.js";
import { type Activity, createActivity } from "./activity/store.js";
import type { Decision } from "./decisions.js";
import { installed } from "./installation.js";
import { createActivityKeys } from "./keys.js";
import {
	createProjects,
	MAX_FOLDERS,
	ON_JOIN,
	TooManyFolders,
} from "./projects.js";
import { makeStorage, NOW, type StorageHarness } from "./test-support.js";

let h: StorageHarness;
let projects: ReturnType<typeof createProjects>;
let recorded: Decision[];
let activity: Activity;
beforeEach(async () => {
	h = await makeStorage();
	recorded = [];
	activity = createActivity({
		db: h.db,
		keys: createActivityKeys(h.secrets),
		clock: h.clock,
	});
	projects = createProjects({
		db: h.db,
		clock: h.clock,
		record: (decision) => void recorded.push(decision),
		moveActivity: activity.move,
	});
	for (const id of ["a", "b"])
		h.db
			.insert(memoryDevice)
			.values({
				id,
				name: id,
				platform: "linux",
				tokenId: `tok-${id}`,
				createdAt: h.now.value,
			})
			.run();
});
afterEach(async () => {
	await h.cleanup();
});

const REPO = "https://example.com/demo/app.git";

/** A folder a computer asked about; returns its random id. */
function folder(device: string, name = "app"): string {
	const localId = randomUUID();
	projects.hello(device, [{ localId, name }]);
	return localId;
}
const say = (
	device: string,
	localId: string,
	answer: AnswerRequest["answer"],
	extra: Partial<AnswerRequest> = {},
) => projects.answer(device, { v: 1, localId, name: "app", answer, ...extra });
const entry = (device: string, localId: string) =>
	h.db
		.select()
		.from(memoryAnswer)
		.where(eq(memoryAnswer.localId, localId))
		.all()
		.find((row) => row.deviceId === device) as typeof memoryAnswer.$inferSelect;
const project = (device: string, localId: string) =>
	h.db
		.select()
		.from(memoryProject)
		.where(eq(memoryProject.id, entry(device, localId).projectId))
		.get() as typeof memoryProject.$inferSelect;
const count = () => h.db.select().from(memoryProject).all().length;
/** A stored session of that computer in the folder's project. */
const sent = (device: string, localId: string) =>
	h.db
		.insert(memorySession)
		.values({
			id: randomUUID(),
			projectId: entry(device, localId).projectId,
			deviceId: device,
			externalId: randomUUID(),
			startedAt: 1,
			lastAt: 1,
			rows: 1,
		})
		.run();

describe("asking", () => {
	test("an unknown folder is a waiting project with its name and nothing else", () => {
		const localId = randomUUID();
		const asked = [{ localId, name: "app" }];
		expect(projects.hello("a", asked)).toEqual([
			{ localId, answer: null, older: null, revision: 0, now: NOW },
		]);
		projects.hello("a", asked);
		expect(count()).toBe(1);
		expect(project("a", localId)).toMatchObject({
			name: "app",
			repositoryKey: null,
			blocked: false,
		});
		expect(entry("a", localId)).toMatchObject({ answer: null, folder: null });
	});

	test("two computers with the same id and name stay apart and see nothing of each other", () => {
		const localId = randomUUID();
		projects.hello("a", [{ localId, name: "app" }]);
		say("a", localId, "yes");
		expect(projects.hello("b", [{ localId, name: "app" }])).toEqual([
			{ localId, answer: null, older: null, revision: 0, now: NOW },
		]);
		expect(count()).toBe(2);
	});

	test("a computer cannot make folders without end", () => {
		const many = Array.from({ length: MAX_FOLDERS }, () => ({
			localId: randomUUID(),
			name: "x",
		}));
		projects.hello("a", many);
		expect(() =>
			projects.hello("a", [{ localId: randomUUID(), name: "x" }]),
		).toThrow(TooManyFolders);
		expect(projects.hello("a", many.slice(0, 1))).toHaveLength(1);
		expect(count()).toBe(MAX_FOLDERS);
	});
});

describe("answering", () => {
	test("stores the answer, what came with it, and raises the revision only on a change", () => {
		const localId = folder("a");
		const reply = say("a", localId, "yes", {
			older: true,
			repository: REPO,
			folder: "~/code/app",
		});
		expect(reply).toEqual({
			localId,
			answer: "yes",
			older: true,
			revision: 1,
			now: NOW,
			yesAt: NOW,
		});
		expect(say("a", localId, "yes").revision).toBe(1);
		expect(entry("a", localId)).toMatchObject({
			folder: "~/code/app",
			older: true,
			decidedIn: "device",
			decidedAt: h.now.value,
		});
		expect(project("a", localId).repositoryKey).toBe("example.com/demo/app");
		expect(say("a", localId, "no")).toEqual({
			localId,
			answer: "no",
			older: null,
			revision: 2,
			now: NOW,
		});
		expect(entry("a", localId).folder).toBeNull();
		// an answer for a folder never asked about is taken too
		const fresh = randomUUID();
		expect(say("a", fresh, "later").answer).toBe("later");
	});

	test("rows are allowed with a Yes only", () => {
		const localId = folder("a");
		expect(projects.gate("a", localId)).toEqual({
			allowed: false,
			answer: null,
		});
		for (const answer of ["later", "facts", "no"] as const) {
			say("a", localId, answer);
			expect(projects.gate("a", localId)).toEqual({ allowed: false, answer });
		}
		say("a", localId, "yes");
		expect(projects.gate("a", localId)).toEqual({
			allowed: true,
			projectId: entry("a", localId).projectId,
			store: "keep",
			// after the "Only facts" above: that one began at NOW, the Yes is another beginning
			yesAt: NOW + 1,
		});
		// one computer's Yes is not another's
		expect(projects.gate("b", localId)).toEqual({
			allowed: false,
			answer: null,
		});
	});

	test("no rows to draw from are asked of an older connection after its computer said No", () => {
		installed(h.db, "a", "one installation");
		installed(h.db, "b", "one installation");
		const drawing = createProjects({
			db: h.db,
			clock: h.clock,
			takesFacts: () => true,
			moveActivity: activity.move,
		});
		const localId = folder("a");
		say("a", localId, "facts");
		const hello = () =>
			drawing.hello("a", [{ localId, name: "app" }])[0] as object;
		expect(hello()).toMatchObject({ take: true });
		h.now.value += 1;
		say("b", localId, "no");
		expect(hello()).not.toHaveProperty("take");
		expect(drawing.gate("a", localId)).toEqual({
			allowed: false,
			answer: "facts",
			heldBack: { answer: "no", at: h.now.value },
		});
		expect(drawing.approved("a", localId)).toBeUndefined();
	});

	test("Only facts takes rows while neod can draw, and keeps nothing but facts of them", () => {
		let can = false;
		const drawing = createProjects({
			db: h.db,
			clock: h.clock,
			takesFacts: () => can,
			moveActivity: activity.move,
		});
		const localId = folder("a");
		say("a", localId, "facts");
		const { projectId } = entry("a", localId);
		const hello = () =>
			drawing.hello("a", [{ localId, name: "app" }])[0] as object;
		expect(drawing.gate("a", localId)).toEqual({
			allowed: false,
			answer: "facts",
		});
		expect(hello()).not.toHaveProperty("take");
		can = true;
		expect(drawing.gate("a", localId)).toEqual({
			allowed: true,
			projectId,
			store: "facts",
			yesAt: NOW,
		});
		expect(hello()).toMatchObject({
			answer: "facts",
			take: true,
			yesAt: NOW,
		});
		// a computer may read the facts of a project it sends
		expect(drawing.visible("a")).toEqual([projectId]);
		drawing.block(projectId, true);
		expect(drawing.gate("a", localId)).toEqual({
			allowed: false,
			answer: "no",
		});
		expect(hello()).not.toHaveProperty("take");
		expect(drawing.visible("a")).toEqual([]);
	});

	test("an answer counts for the computer and the project, so for both of its clones", () => {
		const one = folder("a");
		say("a", one, "yes", { repository: REPO });
		const two = folder("a");
		say("a", two, "yes", { repository: "example.com:demo/app.git" });
		expect(entry("a", two).projectId).toBe(entry("a", one).projectId);
		say("a", two, "no");
		expect(projects.gate("a", one)).toEqual({ allowed: false, answer: "no" });
	});

	test("Yes to No or Only facts asks keep or delete, when something of this computer is stored", () => {
		for (const answer of ["no", "facts"] as const) {
			const localId = folder("a");
			say("a", localId, "yes");
			sent("a", localId);
			say("a", localId, answer);
			expect(entry("a", localId).keepPending).toBe(true);
			say("a", localId, "yes");
			expect(entry("a", localId).keepPending).toBe(false);
		}
		const empty = folder("a");
		say("a", empty, "yes");
		say("a", empty, "no");
		expect(entry("a", empty).keepPending).toBe(false);
		expect(h.db.select().from(memorySession).all()).toHaveLength(2);
	});
});

describe("one repository, two computers", () => {
	test("they become one project when the second Yes arrives, not before", () => {
		const a = folder("a");
		const b = folder("b");
		say("a", a, "yes", { repository: REPO });
		expect(count()).toBe(2);
		say("b", b, "later");
		expect(count()).toBe(2);
		const reply = say("b", b, "yes", {
			repository: "ssh://example.com/demo/app",
		});
		expect(reply.answer).toBe("yes");
		expect(count()).toBe(1);
		expect(entry("b", b).projectId).toBe(entry("a", a).projectId);
		expect(projects.gate("b", b)).toEqual({
			allowed: true,
			projectId: entry("a", a).projectId,
			store: "keep",
			yesAt: NOW,
		});
	});

	test("a project with a No is not joined", () => {
		const a = folder("a");
		say("a", a, "yes", { repository: REPO });
		sent("a", a);
		say("a", a, "no");
		const b = folder("b");
		say("b", b, "yes", { repository: REPO });
		expect(entry("b", b).projectId).not.toBe(entry("a", a).projectId);
		expect(projects.sameRepositoryAs(entry("b", b).projectId)).toBe(
			entry("a", a).projectId,
		);
		expect(projects.visible("b")).toEqual([entry("b", b).projectId]);
	});

	test("a blocked project is never joined, and its repository stays blocked for the new computer", () => {
		const a = folder("a");
		say("a", a, "yes", { repository: REPO });
		projects.block(entry("a", a).projectId, true);
		for (const answer of ["yes", "facts"] as const) {
			const b = folder("b");
			expect(say("b", b, answer, { repository: REPO }).answer).toBe("no");
			expect(projects.gate("b", b)).toEqual({ allowed: false, answer: "no" });
			expect(entry("b", b).projectId).not.toBe(entry("a", a).projectId);
			expect(project("b", b).blocked).toBe(true);
			expect(projects.sameRepositoryAs(entry("b", b).projectId)).not.toBeNull();
		}
	});

	test("a blocked folder that turns out to be a repository blocks the repository", () => {
		const a = folder("a");
		say("a", a, "yes", { repository: REPO });
		const b = folder("b");
		projects.block(entry("b", b).projectId, true);
		say("b", b, "yes", { repository: REPO });
		expect(project("a", a).blocked).toBe(true);
		expect(projects.gate("a", a)).toEqual({ allowed: false, answer: "no" });
		expect(recorded.filter((d) => d.kind === "blocked")).toHaveLength(2);
	});

	test("content is never moved: a folder that has sessions, or is blocked, stays its own project and names the other", () => {
		const a = folder("a");
		say("a", a, "yes", { repository: REPO });
		const stored = folder("b");
		say("b", stored, "yes");
		sent("b", stored);
		say("b", stored, "yes", { repository: REPO });
		const mine = entry("b", stored).projectId;
		const theirs = entry("a", a).projectId;
		expect(mine).not.toBe(theirs);
		expect(projects.sameRepositoryAs(mine)).toBe(theirs);
		expect(projects.sameRepositoryAs(theirs)).toBe(mine);
		const blocked = folder("b");
		projects.block(entry("b", blocked).projectId, true);
		expect(say("b", blocked, "yes", { repository: REPO }).answer).toBe("no");
		expect(entry("b", blocked).projectId).not.toBe(theirs);
	});

	test("a No that becomes a Yes joins the two when its own project has nothing stored", () => {
		const a = folder("a");
		say("a", a, "yes", { repository: REPO });
		say("a", a, "no");
		const b = folder("b");
		say("b", b, "yes", { repository: REPO });
		sent("b", b);
		expect(entry("a", a).projectId).not.toBe(entry("b", b).projectId);
		expect(say("a", a, "yes").answer).toBe("yes");
		expect(entry("a", a).projectId).toBe(entry("b", b).projectId);
		expect(count()).toBe(1);
		expect(projects.sameRepositoryAs(entry("a", a).projectId)).toBeNull();
	});

	// a computer on Only facts reports numbers, commits and pull requests before it has a fact
	test("joining takes along what the computer reported, readable as before", () => {
		const a = folder("a");
		say("a", a, "facts", { repository: REPO });
		const b = folder("b");
		say("b", b, "yes", { repository: REPO });
		sent("b", b);
		const from = entry("a", a).projectId;
		const into = entry("b", b).projectId;
		expect(from).not.toBe(into);

		const at = h.now.value - 1000;
		const commit = (nth: number, subject: string) => ({
			type: "commit" as const,
			at,
			author: "user",
			nth,
			sha: `${nth}`.repeat(40),
			added: 1,
			removed: 0,
			files: 1,
			subject,
			byClaude: false,
		});
		activity.add({ device: "a", project: from, session: "s-a", full: true }, [
			{
				type: "usage",
				at,
				key: "k1",
				model: "claude-sonnet-5-5",
				agent: false,
				input: 10,
				output: 5,
				cacheRead: 0,
				cacheWrite: 0,
			},
			commit(0, "Both saw this one"),
			commit(1, "Only a saw this one"),
			{ type: "pr", at, number: 4, action: "created" },
		]);
		activity.add({ device: "b", project: into, session: "s-b", full: true }, [
			commit(0, "Both saw this one"),
		]);
		activity.github.put(from, {
			number: 4,
			url: "https://example.com/demo/app/pull/4",
			title: "Cedar boards",
			state: "open",
			openedAt: at,
			mergedAt: null,
			closedAt: null,
		});
		activity.notes.add(from, at, "Buy a latch");
		h.db
			.insert(memoryAgentFile)
			.values({
				name: "plan.md",
				by: "computer",
				deviceId: "a",
				projectId: from,
				at,
				size: 1,
				sha256: "0",
			})
			.run();

		say("a", a, "yes");
		expect(entry("a", a).projectId).toBe(into);
		expect(count()).toBe(1);
		const range = { from: 0, to: h.now.value + 1000 };
		expect(activity.usage(range)).toMatchObject([{ project: into }]);
		expect(
			activity.commits(range).map((c) => [c.project, c.nth, c.subject]),
		).toEqual([
			[into, 0, "Both saw this one"],
			[into, 1, "Only a saw this one"],
		]);
		expect(activity.prs(range)).toMatchObject([{ project: into, number: 4 }]);
		expect(activity.github.list(range)).toMatchObject([
			{ project: into, title: "Cedar boards" },
		]);
		expect(activity.notes.list(range)).toMatchObject([
			{ project: into, text: "Buy a latch" },
		]);
		expect(h.db.select().from(memoryAgentFile).all()).toMatchObject([
			{ projectId: into },
		]);
	});

	test("a project with a page is not joined: a page is never moved", () => {
		const a = folder("a");
		say("a", a, "yes", { repository: REPO });
		const b = folder("b");
		h.db
			.insert(memoryPage)
			.values({
				id: "page-b",
				noteId: "note-b",
				kind: "project",
				projectId: entry("b", b).projectId,
				createdAt: 1,
			})
			.run();
		say("b", b, "yes", { repository: REPO });
		expect(entry("b", b).projectId).not.toBe(entry("a", a).projectId);
	});

	// a new table that hangs on a project fails here until somebody decides what a join does with its rows
	test("every table that hangs on a project says what a join does with it", () => {
		const names = h.db.$client
			.prepare("select name from sqlite_master where type = 'table'")
			.all()
			.map((row) => (row as { name: string }).name);
		const hanging = names.filter((name) => {
			const keys = h.db.$client.pragma(`foreign_key_list(${name})`) as {
				table: string;
			}[];
			const columns = h.db.$client.pragma(`table_info(${name})`) as {
				name: string;
			}[];
			return (
				keys.some((key) => key.table === "memory_project") ||
				(name.startsWith("memory_") &&
					columns.some((column) => column.name === "project_id"))
			);
		});
		expect(Object.keys(ON_JOIN).sort()).toEqual(hanging.sort());
	});

	// a block the owner took over from a page stays "of that project", also once the project is part of another
	test("joining takes along which project a taken-over paragraph came from", () => {
		const a = folder("a");
		say("a", a, "yes", { repository: REPO });
		say("a", a, "no");
		const b = folder("b");
		say("b", b, "yes", { repository: REPO });
		sent("b", b);
		h.db
			.insert(memoryParagraphOrigin)
			.values({ paragraphId: "gone", projectId: entry("a", a).projectId })
			.run();
		// and what the owner took off a page of it
		h.db
			.insert(memoryPage)
			.values({ id: "page", noteId: "note", kind: "topic", createdAt: 1 })
			.run();
		h.db
			.insert(memoryParagraphOff)
			.values({
				pageId: "page",
				paragraphId: "gone",
				factId: "f",
				projectId: entry("a", a).projectId,
				mark: "m",
				at: 1,
			})
			.run();
		say("a", a, "yes");
		expect(h.db.select().from(memoryParagraphOrigin).all()).toEqual([
			{ paragraphId: "gone", projectId: entry("b", b).projectId },
		]);
		expect(
			h.db
				.select()
				.from(memoryParagraphOff)
				.all()
				.map((r) => r.projectId),
		).toEqual([entry("b", b).projectId]);
	});

	test("with something stored on its side both stay, also when the Yes comes from the app", () => {
		const a = folder("a");
		say("a", a, "yes", { repository: REPO });
		sent("a", a);
		say("a", a, "no");
		const b = folder("b");
		say("b", b, "yes", { repository: REPO });
		const mine = entry("a", a).projectId;
		expect(projects.setAnswer(mine, "a", "yes")).toBe(mine);
		expect(projects.sameRepositoryAs(mine)).toBe(entry("b", b).projectId);
		// an empty one joins when the Yes is set in the app
		const c = folder("a", "third");
		say("a", c, "no");
		say("a", c, "yes", { repository: "https://example.com/demo/other" });
		const d = folder("b", "fourth");
		say("b", d, "facts", { repository: "https://example.com/demo/other" });
		const target = entry("a", c).projectId;
		expect(projects.setAnswer(entry("b", d).projectId, "b", "yes")).toBe(
			target,
		);
		expect(entry("b", d).projectId).toBe(target);
	});

	test("No on all computers covers every project of the repository, and taking it back lets an empty one join", () => {
		const a = folder("a");
		say("a", a, "yes", { repository: REPO });
		const one = entry("a", a).projectId;
		projects.block(one, true);
		const b = folder("b");
		say("b", b, "yes", { repository: REPO });
		const two = entry("b", b).projectId;
		projects.block(two, false);
		expect(projects.gate("a", a).allowed).toBe(true);
		expect(projects.gate("b", b)).toEqual({
			allowed: true,
			projectId: one,
			store: "keep",
			yesAt: NOW + 1,
		});
		expect(count()).toBe(1);
	});
});

describe("what is written to the list of decisions", () => {
	test("every change away from Yes, and No or Only facts from anything", () => {
		const localId = folder("a");
		const id = entry("a", localId).projectId;
		const last = () => recorded.at(-1);
		say("a", localId, "yes");
		expect(recorded).toEqual([]);
		say("a", localId, "no");
		expect(last()).toEqual({
			kind: "no",
			project: id,
			device: "a",
			folder: localId,
			revision: 2,
			at: h.now.value,
		});
		say("a", localId, "no");
		expect(recorded).toHaveLength(1);
		say("a", localId, "facts");
		expect(last()).toMatchObject({ kind: "facts", revision: 3 });
		say("a", localId, "yes");
		projects.setAnswer(id, "a", "later");
		expect(last()).toMatchObject({ kind: "later", revision: 5 });
		// "ask later" that never was a Yes says nothing worth keeping
		const other = folder("a");
		say("a", other, "later");
		expect(recorded).toHaveLength(3);
	});

	test("a block and its end, with the folders it covered", () => {
		const a = folder("a");
		say("a", a, "yes", { repository: REPO });
		const id = entry("a", a).projectId;
		projects.block(id, true);
		expect(recorded.at(-1)).toEqual({
			kind: "blocked",
			project: id,
			folders: [{ device: "a", folder: a }],
			at: h.now.value,
		});
		projects.block(id, false);
		expect(recorded.at(-1)).toEqual({
			kind: "unblocked",
			project: id,
			at: h.now.value,
		});
		// a project that turns out to be a blocked repository is blocked, and that is noted too
		projects.block(id, true);
		recorded.length = 0;
		const b = folder("b");
		say("b", b, "yes", { repository: REPO });
		expect(recorded.map((d) => d.kind)).toContain("blocked");
	});
});

describe("in the Memory app", () => {
	test("an answer set there reaches the computer through its hello", () => {
		const localId = folder("a");
		const id = entry("a", localId).projectId;
		projects.setAnswer(id, "a", "yes", true);
		expect(projects.hello("a", [{ localId, name: "app" }])).toEqual([
			{
				localId,
				answer: "yes",
				older: true,
				revision: 1,
				now: NOW,
				yesAt: NOW,
			},
		]);
		expect(entry("a", localId).decidedIn).toBe("app");
		expect(() => projects.setAnswer(id, "b", "yes")).toThrow();
	});

	test("No on all computers stops every one of them until it is taken back", () => {
		const a = folder("a");
		const b = folder("b");
		say("a", a, "yes", { repository: REPO });
		say("b", b, "yes", { repository: REPO });
		const id = entry("a", a).projectId;
		sent("a", a);
		const before = entry("b", b).revision;
		projects.block(id, true);
		for (const [device, localId] of [
			["a", a],
			["b", b],
		] as const) {
			expect(projects.gate(device, localId)).toEqual({
				allowed: false,
				answer: "no",
			});
			expect(say(device, localId, "yes").answer).toBe("no");
		}
		expect(entry("b", b).revision).toBeGreaterThan(before);
		expect(entry("a", a).keepPending).toBe(true);
		expect(entry("b", b).keepPending).toBe(false);
		projects.keep(id, "a");
		expect(entry("a", a).keepPending).toBe(false);
		projects.block(id, false);
		expect(projects.gate("b", b)).toEqual({
			allowed: true,
			projectId: id,
			store: "keep",
			yesAt: expect.any(Number),
		});
	});

	test("a computer sees the projects it sends, and those allowed to it besides", () => {
		const a = folder("a");
		const b = folder("b");
		say("a", a, "yes");
		say("b", b, "yes");
		const mine = entry("a", a).projectId;
		const theirs = entry("b", b).projectId;
		expect(projects.visible("a")).toEqual([mine]);
		projects.grant("a", theirs, true);
		projects.grant("a", theirs, true);
		expect(projects.visible("a").sort()).toEqual([mine, theirs].sort());
		projects.grant("a", theirs, false);
		say("a", a, "no");
		expect(projects.visible("a")).toEqual([]);
	});
});
