import {
	appendFile,
	chmod,
	cp,
	mkdir,
	readFile,
	rm,
	stat,
} from "node:fs/promises";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { createTokenService } from "../api-tokens/service.js";
import {
	assistantMemory,
	memoryDevice,
	memoryGrant,
	memoryProject,
	memorySession,
} from "../db/schema.js";
import {
	applyDecisions,
	createDecisionLog,
	type Decision,
} from "./decisions.js";
import { createDevices } from "./devices.js";
import { createFacts } from "./facts/store.js";
import { createFactKeys } from "./keys.js";
import { createProjects } from "./projects.js";
import { createRawStore } from "./raw-store.js";
import {
	filesBelow,
	makeStorage,
	row,
	type StorageHarness,
} from "./test-support.js";

let h: StorageHarness;
let dir: string;
let log: ReturnType<typeof createDecisionLog>;
beforeEach(async () => {
	h = await makeStorage();
	dir = join(h.dir, "memory-deletions");
	log = createDecisionLog(dir);
});
afterEach(async () => {
	await h.cleanup();
});

const store = () =>
	createRawStore({ db: h.db, keys: h.keys, places: h.places });
const replayed = () =>
	createFacts({
		db: h.db,
		keys: createFactKeys(h.secrets),
		clock: h.clock,
	});
const apply = () => {
	const tokens = createTokenService(h.db, h.clock);
	return applyDecisions({
		db: h.db,
		raw: store(),
		decisions: createDecisionLog(dir).read().decisions,
		devices: createDevices({ db: h.db, tokens, clock: h.clock }),
		projects: createProjects({
			db: h.db,
			clock: h.clock,
			moveActivity: () => {},
		}),
		unlink: replayed().unlinkSessions,
		unquote: replayed().unquote,
	});
};
const project = (id: string): Decision => ({ kind: "project", id, at: 1 });
const ids = () =>
	log
		.read()
		.decisions.map((d) => ("id" in d ? d.id : "project" in d ? d.project : ""));
const sessionIds = () =>
	h.db
		.select()
		.from(memorySession)
		.all()
		.map((s) => s.id);
const projectIds = () =>
	h.db
		.select()
		.from(memoryProject)
		.all()
		.map((p) => p.id);

async function filled() {
	const s = store();
	const a = h.session("p1");
	const b = h.session("p1");
	const c = h.session("p2");
	for (const session of [a, b, c]) await s.append(session, [row("u1")]);
	return { a, b, c };
}

describe("the list of decisions", () => {
	test("holds ids, kinds and times only, 0600 in a 0700 folder; nothing is made until something is written", async () => {
		await apply();
		await expect(stat(dir)).rejects.toThrow();
		expect(log.record(project("p1"))).toBe(true);
		log.record({ kind: "session", project: "p2", id: "s9", at: 2 });
		const file = join(dir, "decisions.jsonl");
		expect((await stat(dir)).mode & 0o777).toBe(0o700);
		expect((await stat(file)).mode & 0o777).toBe(0o600);
		expect(
			(await readFile(file, "utf8"))
				.split("\n")
				.filter(Boolean)
				.map((line) => JSON.parse(line)),
		).toEqual([
			{ kind: "project", id: "p1", at: 1 },
			{ kind: "session", project: "p2", id: "s9", at: 2 },
		]);
		// whatever else a caller passes along is not written, and no path gets in as an id
		log.record({ ...project("p3"), name: "secret-project" } as never);
		expect(await readFile(file, "utf8")).not.toContain("secret-project");
		expect(log.record(project("a name/with words"))).toBe(false);
	});

	test("is to be trusted from its start mark on; without one it counts as missing", async () => {
		expect(log.state()).toBe("missing");
		log.record(project("p1"));
		expect(createDecisionLog(dir).state()).toBe("missing");
		log.begin(5);
		expect(log.state()).toBe("ok");
		expect(createDecisionLog(dir).state()).toBe("ok");
		expect(ids()).toContain("p1");
	});

	test("a damaged line is noticed, costs no other record, and is set aside by a new start", async () => {
		log.begin(1);
		log.record(project("p1"));
		await appendFile(join(dir, "decisions.jsonl"), '\n{"kind":"proj');
		expect(createDecisionLog(dir).state()).toBe("damaged");
		log.record(project("p2"));
		const again = createDecisionLog(dir);
		expect(again.state()).toBe("damaged");
		expect(ids()).toEqual(["", "p1", "p2"]);
		again.begin(9);
		expect(again.state()).toBe("ok");
		expect(createDecisionLog(dir).state()).toBe("ok");
		expect(ids().filter(Boolean)).toEqual(["p1", "p2"]);
		// the damaged one is kept beside it
		expect(await filesBelow(dir)).toHaveLength(2);
	});

	test("a list that cannot be read or written does not throw at the start, and is not trusted", async () => {
		await mkdir(join(dir, "decisions.jsonl"), { recursive: true });
		const broken = createDecisionLog(dir);
		expect(broken.state()).toBe("damaged");
		expect(broken.read().decisions).toEqual([]);
		expect(broken.record(project("p1"))).toBe(false);
		await rm(join(dir, "decisions.jsonl"), { recursive: true });
		log.begin(1);
		await chmod(join(dir, "decisions.jsonl"), 0o400);
		const readOnly = createDecisionLog(dir);
		expect(readOnly.state()).toBe("ok");
		expect(readOnly.record(project("p1"))).toBe(false);
		expect(readOnly.state()).toBe("damaged");
		// also after a restart, when nothing of the line reached the file
		expect(createDecisionLog(dir).state()).toBe("damaged");
		createDecisionLog(dir).begin(2);
		expect(createDecisionLog(dir).state()).toBe("ok");
	});

	test("what an older backup brought back is deleted again, the rows before anything can read them", async () => {
		const { a, c } = await filled();
		// the backup was made with everything there; the deletion came after it, and the list is not part of a backup
		const backup = join(h.dir, "backup");
		await cp(h.disk, backup, { recursive: true });
		log.record(project("p1"));
		log.record({ kind: "session", project: "p2", id: c.id, at: 2 });
		const done = apply();
		// synchronously: no request is answered in between
		expect(projectIds()).toEqual(["p2"]);
		expect(sessionIds()).toEqual([]);
		await done;
		expect(await filesBelow(h.disk)).toEqual([]);
		expect(h.keys.get("p1")).toBeNull();
		// a project whose conversations were deleted keeps its row and its key
		expect(h.keys.get("p2")).not.toBeNull();
		expect(
			h.db.select().from(memorySession).where(eq(memorySession.id, a.id)).get(),
		).toBeUndefined();
	});

	test("with the NAS away the rows and keys go now, the files at a later start", async () => {
		h.neoShare();
		await store().moveTo("nas");
		await filled();
		log.record(project("p1"));
		h.nas.state.gone = true;
		await apply();
		expect(projectIds()).toEqual(["p2"]);
		expect(h.keys.get("p1")).toBeNull();
		h.nas.state.gone = false;
		await apply();
		const left = await filesBelow(join(h.nasRoot, "nas1/box1/memory"));
		expect(left.filter((f) => f.startsWith("p1/"))).toEqual([]);
		expect(left).toHaveLength(2);
	});
});

describe("an OK to see a project in an older database", () => {
	const grants = () =>
		h.db
			.select()
			.from(memoryGrant)
			.all()
			.map((g) => `${g.deviceId} ${g.projectId}`)
			.sort();

	test("that was taken back goes again; one given again after that stays", async () => {
		h.session("p1");
		h.session("p2");
		for (const id of ["d1", "d2"])
			h.db
				.insert(memoryDevice)
				.values({
					id,
					name: id,
					platform: "linux",
					tokenId: `tok-${id}`,
					createdAt: 1,
				})
				.onConflictDoNothing()
				.run();
		const projects = createProjects({
			db: h.db,
			clock: h.clock,
			record: (decision) => void log.record(decision),
			moveActivity: () => {},
		});
		projects.grant("d1", "p2", true);
		projects.grant("d2", "p2", true);
		projects.grant("d1", "p2", false);
		projects.grant("d2", "p2", false);
		projects.grant("d2", "p2", true);
		// what a backup from before brings back
		h.db.insert(memoryGrant).values({ deviceId: "d1", projectId: "p2" }).run();
		await apply();
		expect(grants()).toEqual(["d2 p2"]);
		// and the list alone gives no OK to a database that has none
		h.db.delete(memoryGrant).run();
		await apply();
		expect(grants()).toEqual([]);
	});
});

describe("facts in an older database", () => {
	const facts = () =>
		createFacts({
			db: h.db,
			keys: createFactKeys(h.secrets),
			clock: h.clock,
			mirror: {
				put: (id, fact) =>
					void h.db
						.insert(assistantMemory)
						.values({ id, text: fact.text, manual: true, createdAt: 1 })
						.run(),
				drop: (id) =>
					void h.db
						.delete(assistantMemory)
						.where(eq(assistantMemory.id, id))
						.run(),
			},
		});
	const add = (
		text: string,
		session: string | null,
		origin: "session" | "app" | "command" = "session",
	) =>
		facts().add({
			project: session === null ? null : "p2",
			kind: "fact",
			text,
			level:
				origin === "app" ? "owner" : origin === "command" ? "said" : "guess",
			origin,
			source:
				session === null
					? { type: "none" }
					: {
							type: "session",
							session,
							number: 1,
							device: "d1",
							stored: true,
						},
			happenedAt: 1,
		}).fact?.id as string;
	const left = () =>
		facts()
			.list({ projects: null, everywhere: true })
			.facts.map((f) => f.text)
			.sort();
	const notes = () =>
		h.db
			.select()
			.from(assistantMemory)
			.all()
			.map((n) => n.text);

	test("what came back only as seen is only seen in an older database too", async () => {
		await filled();
		const back = add("zz back", null, "app");
		const asWas = add("zz as it was", null, "app");
		const at = h.clock() + 1;
		log.record(
			{ kind: "current", id: back, at, seen: true },
			{ kind: "current", id: asWas, at },
		);
		await apply();
		expect(facts().get(back)?.fact.level).toBe("seen");
		expect(facts().get(asWas)?.fact.level).toBe("owner");
	});

	test("a deleted fact does not come back, nor its note", async () => {
		await filled();
		const gone = add("zz gone", null, "app");
		add("zz stays", null, "app");
		expect(notes().sort()).toEqual(["zz gone", "zz stays"]);
		log.record({ kind: "fact", id: gone, at: 2 });
		await apply();
		expect(left()).toEqual(["zz stays"]);
		expect(notes()).toEqual(["zz stays"]);
	});

	test("a deleted session takes what was drawn from it, the keep time's deletion does not", async () => {
		const { a, b, c } = await filled();
		add("from the deleted one", c.id);
		add("written in the app", c.id, "app");
		const asked = add("asked to remember", c.id, "command");
		add("from the one that aged out", b.id);
		// drawn with its quoted words, which a restore brings back
		const quoted = facts().add({
			project: b.projectId,
			kind: "fact",
			text: "quoted from the one that aged out",
			quote: "the quoted words",
			level: "said",
			origin: "session",
			source: {
				type: "session",
				session: b.id,
				number: 1,
				device: "d1",
				stored: true,
			},
			happenedAt: 1,
		}).fact?.id as string;
		log.record(
			{ kind: "session", project: c.projectId, id: c.id, at: 2 },
			{
				kind: "session",
				project: b.projectId,
				id: b.id,
				at: 2,
				facts: "kept",
			},
		);
		await apply();
		expect(sessionIds()).toEqual([a.id]);
		expect(left()).toEqual([
			"asked to remember",
			"from the one that aged out",
			"quoted from the one that aged out",
			"written in the app",
		]);
		expect(facts().get(quoted)?.fact.quote).toBeNull();
		// it stays, without the place in the conversation that went
		expect(facts().get(asked)?.fact.source).toEqual({
			type: "none",
			device: "d1",
		});
	});
});
