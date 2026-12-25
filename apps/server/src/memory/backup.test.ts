// Memory in neod's backup: what a run takes, and what comes back. The files are sealed with real keys from the secret store of a
// real database; restic itself is stood in for by copying the folders a run would mount, and a restore goes through the swap
// that puts neod's data back. Made-up conversations only.

import { randomBytes, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import {
	chmod,
	cp,
	mkdir,
	mkdtemp,
	readFile,
	rm,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { createTokenService } from "../api-tokens/service.js";
import { prepareStaging } from "../backups/neo-self/backup.js";
import {
	type NeoSelfPaths,
	restoredPathOf,
	SELF_MOUNTS,
} from "../backups/neo-self/paths.js";
import { swapIn } from "../backups/neo-self/swap.js";
import { runMigrations } from "../db/migrate.js";
import { type Db, openDb } from "../db/open.js";
import { memoryDevice, memoryProject, memorySession } from "../db/schema.js";
import { SecretStore } from "../secrets/store.js";
import { conversationsForBackup } from "./backup-source.js";
import { RAW_MARKER } from "./location.js";
import { bytesBelow, fakeNas, filesBelow, NOW, row } from "./test-support.js";
import { createMemory, type Memory } from "./wiring.js";

const TEXT = "MARKER-the-purple-heron-4711";

interface Box {
	paths: NeoSelfPaths;
	dir: string;
	db: Db;
	memory: Memory;
	nas: ReturnType<typeof fakeNas>;
}

let base: string;
let opened: Box[];

beforeEach(async () => {
	base = await mkdtemp(join(tmpdir(), "neo-memory-backup-"));
	opened = [];
});
afterEach(async () => {
	for (const box of opened) stop(box);
	await rm(base, { recursive: true, force: true });
});

const pathsOf = (name: string): NeoSelfPaths => {
	const at = (...p: string[]) => join(base, name, ...p);
	return {
		db: at("var", "neo.db"),
		secretKey: at("var", "secret.key"),
		stagingRoot: at("var", "staging"),
		restoredRoot: at("var", "restored"),
		stacksRoot: at("srv", "stacks"),
		stacksState: at("var", "stacks"),
		wallpaperDir: at("var", "desktop", "wallpaper"),
		iconsDir: at("var", "desktop", "icons"),
		notesDir: at("var", "notes"),
		memoryRestoredDir: at("var", "memory-restored"),
		envFile: at("etc", "neo.env"),
	};
};

/** neod on a machine: its database, vault key and Memory, as a start finds them. */
async function start(
	name: string,
	nas = fakeNas(join(base, "nas")),
): Promise<Box> {
	const paths = pathsOf(name);
	await mkdir(join(base, name, "var"), { recursive: true });
	if (!existsSync(paths.secretKey))
		await writeFile(paths.secretKey, randomBytes(32), { mode: 0o600 });
	const db = openDb(paths.db);
	runMigrations(db);
	const clock = () => NOW;
	const secrets = new SecretStore(db, await readFile(paths.secretKey), clock);
	const dir = join(base, name, "var", "memory");
	const memory = createMemory({
		db,
		secrets,
		tokens: createTokenService(db, clock),
		clock,
		dir,
		nas,
		hostname: () => "neo-host",
	});
	const box = { paths, dir, db, memory, nas };
	opened.push(box);
	return box;
}

/** neod stops. */
function stop(box: Box) {
	box.memory.stop();
	if (box.db.$client.open) box.db.$client.close();
}

/** A project of a computer with one stored conversation. */
async function conversation(box: Box, text = TEXT) {
	const projectId = randomUUID();
	const id = randomUUID();
	box.db
		.insert(memoryProject)
		.values({ id: projectId, name: "demo", createdAt: NOW })
		.run();
	box.db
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
	box.db
		.insert(memorySession)
		.values({
			id,
			projectId,
			deviceId: "dev1",
			externalId: randomUUID(),
			startedAt: NOW,
			lastAt: NOW,
		})
		.run();
	// as the first computer of a real neod does
	if (box.memory.decisions.state() !== "ok") box.memory.decisions.begin(NOW);
	await box.memory.raw.append({ id, projectId }, [row("u1", text)]);
	return { id, projectId };
}

const texts = async (box: Box, session: { id: string; projectId: string }) =>
	(await box.memory.raw.read(session, 1, 500)).map((r) => r.text);

const sessions = (box: Box) => box.db.select().from(memorySession).all();

const source = (box: Box) =>
	conversationsForBackup(
		{
			db: box.db,
			clock: () => NOW,
			dir: box.dir,
			nas: box.nas,
			hostname: () => "neo-host",
		},
		() => box.memory,
	);

/** One backup: what a run stages and mounts, copied as restic would write it. */
async function backup(box: Box) {
	const runId = randomUUID();
	const prepared = await prepareStaging(runId, {
		paths: box.paths,
		db: box.db.$client,
		conversations: source(box),
	});
	const snapshot = join(base, `snapshot-${runId}`);
	for (const { id, source: from } of prepared.sources) {
		const mount = SELF_MOUNTS.find((m) => m.id === id);
		if (!mount) throw new Error(id);
		await cp(from, restoredPathOf(snapshot, mount), { recursive: true });
	}
	await rm(prepared.staged, { recursive: true, force: true });
	return { snapshot, ...prepared };
}

/** A restore in place: the snapshot is staged and swapped in while neod is stopped. */
async function restore(paths: NeoSelfPaths, snapshot: string) {
	const id = "20261224-1200";
	const staged = join(paths.stagingRoot, "neo-self", id);
	await mkdir(join(paths.db, ".."), { recursive: true });
	await cp(snapshot, staged, { recursive: true });
	// as the restore job leaves them
	for (const dir of [join(staged, ".."), staged, join(staged, "neo-self")])
		await chmod(dir, 0o700);
	let now = 1_000;
	const result = await swapIn(id, {
		paths,
		neoUid: process.getuid?.() ?? 0,
		neoGid: process.getgid?.() ?? 0,
		rootUid: process.getuid?.() ?? 0,
		systemctl: async () => ({ code: 0 }),
		healthy: async () => true,
		sleep: async (ms) => {
			now += ms;
		},
		now: () => now,
		log: () => {},
		settleMs: 0,
		healthWaitMs: 1000,
		healthEveryMs: 100,
	});
	expect(result.message).toBeDefined();
	if (!result.ok) throw new Error(result.message);
}

describe("what a backup of neod takes of Memory", () => {
	test("the sealed conversations, and not the index, the model or the list of deletions", async () => {
		const box = await start("box");
		await conversation(box);
		for (const beside of ["index", "model", "deletions"]) {
			await mkdir(`${box.dir}-${beside}`, { recursive: true });
			await writeFile(join(`${box.dir}-${beside}`, "x"), "x");
		}
		const taken = await backup(box);
		expect(taken.conversationsMissing).toBeUndefined();
		expect(taken.sources.find((s) => s.id === "memory")?.source).toBe(box.dir);
		expect(taken.sources.some((s) => s.source.startsWith(`${box.dir}-`))).toBe(
			false,
		);
		// sealed: no word of the conversation is readable in them
		expect((await bytesBelow(box.dir)).toString()).not.toContain(TEXT);
	});

	test("no folder where nothing is stored", async () => {
		const box = await start("box");
		const taken = await backup(box);
		expect(taken.sources.map((s) => s.id)).not.toContain("memory");
		expect(taken.conversationsMissing).toBeUndefined();
	});

	test("from the NAS when they are there, with the mark that says it is the share", async () => {
		const box = await start("box");
		const place = {
			location: "nas" as const,
			share: "nas1",
			folder: "box1/memory",
		};
		await box.memory.places.root(place, { create: true });
		box.memory.places.save({ at: place });
		const session = await conversation(box);
		const taken = await backup(box);
		const root = join(box.nas.pathOf("nas1"), "box1", "memory");
		expect(taken.sources.find((s) => s.id === "memory")?.source).toBe(root);
		expect(taken.conversationsMark).toBe(join(root, RAW_MARKER));
		expect(existsSync(join(root, session.projectId, `${session.id}.mem`))).toBe(
			true,
		);
	});

	test("while the share is away, the rest is taken and the run is told what is missing", async () => {
		const box = await start("box");
		const place = {
			location: "nas" as const,
			share: "nas1",
			folder: "box1/memory",
		};
		await box.memory.places.root(place, { create: true });
		box.memory.places.save({ at: place });
		await conversation(box);
		box.nas.state.gone = true;
		const taken = await backup(box);
		expect(taken.conversationsMissing).toBe(true);
		expect(taken.sources.map((s) => s.id)).toEqual(
			expect.arrayContaining(["database", "vault-key"]),
		);
		expect(taken.sources.map((s) => s.id)).not.toContain("memory");
	});

	test("while the feature is off, what it stored is still taken", async () => {
		const box = await start("box");
		await conversation(box);
		const prepared = await prepareStaging(randomUUID(), {
			paths: box.paths,
			db: box.db.$client,
			conversations: conversationsForBackup(
				{
					db: box.db,
					clock: () => NOW,
					dir: box.dir,
					hostname: () => "neo-host",
				},
				() => undefined,
			),
		});
		expect(prepared.sources.find((s) => s.id === "memory")?.source).toBe(
			box.dir,
		);
		expect(prepared.conversationsPartial).toBeUndefined();
	});

	/** neod started with the feature off: nothing of Memory runs. */
	const whileOff = (box: Box) =>
		prepareStaging(randomUUID(), {
			paths: box.paths,
			db: box.db.$client,
			conversations: conversationsForBackup(
				{
					db: box.db,
					clock: () => NOW,
					dir: box.dir,
					nas: box.nas,
					hostname: () => "neo-host",
				},
				() => undefined,
			),
		});

	test("while the feature is off, a restore that was not finished makes the run incomplete", async () => {
		const box = await start("box");
		const session = await conversation(box);
		// still in the folder a restore fills
		const waiting = join(`${box.dir}-restored`, session.projectId);
		await mkdir(waiting, { recursive: true });
		await writeFile(join(waiting, `${session.id}.mem`), "sealed");
		const prepared = await whileOff(box);
		expect(prepared.sources.find((s) => s.id === "memory")?.source).toBe(
			box.dir,
		);
		expect(prepared.conversationsPartial).toBe(true);
	});

	test("while the feature is off, a move that was cut off still gives what is at its start", async () => {
		const box = await start("box");
		await conversation(box);
		box.memory.places.save({
			at: { location: "disk" },
			moving: { location: "nas", share: "nas1", folder: "box1/memory" },
		});
		const prepared = await whileOff(box);
		expect(prepared.sources.find((s) => s.id === "memory")?.source).toBe(
			box.dir,
		);
		expect(prepared.conversationsMissing).toBeUndefined();
		expect(prepared.conversationsPartial).toBe(true);
	});
});

describe("a restore", () => {
	test("brings the conversations back to a disk that lost them, readable with the restored keys", async () => {
		const box = await start("box");
		const session = await conversation(box);
		const { snapshot } = await backup(box);
		stop(box);
		await rm(box.dir, { recursive: true });
		await restore(box.paths, snapshot);
		// into the folder beside, not over the raw one
		expect(await filesBelow(box.paths.memoryRestoredDir)).toEqual([
			`${session.projectId}/${session.id}.mem`,
		]);
		expect(existsSync(box.dir)).toBe(false);

		const again = await start("box");
		expect(await again.memory.restore.run()).toBe(true);
		expect(await texts(again, session)).toEqual([TEXT]);
		expect(await filesBelow(again.paths.memoryRestoredDir)).toEqual([]);
	});

	test("does not write over what the raw folder has", async () => {
		const box = await start("box");
		const session = await conversation(box);
		const { snapshot } = await backup(box);
		await box.memory.raw.append(session, [row("u2", "written since")]);
		stop(box);
		await restore(box.paths, snapshot);
		const again = await start("box");
		expect(await again.memory.restore.run()).toBe(true);
		expect(await texts(again, session)).toEqual([TEXT, "written since"]);
	});

	test("does not bring back what was deleted after the backup", async () => {
		const box = await start("box");
		const gone = await conversation(box, "MARKER-to-be-forgotten");
		const kept = await conversation(box);
		const { snapshot } = await backup(box);
		await box.memory.removal.forget(gone.projectId);
		stop(box);
		await restore(box.paths, snapshot);

		const again = await start("box");
		expect(await again.memory.restore.run()).toBe(true);
		expect(sessions(again).map((s) => s.id)).toEqual([kept.id]);
		for (const dir of [again.dir, again.paths.memoryRestoredDir])
			expect(
				(await filesBelow(dir)).filter((f) => f.startsWith(gone.projectId)),
			).toEqual([]);
		expect(await texts(again, kept)).toEqual([TEXT]);
	});

	test("on a fresh machine asks once, then puts the conversations back", async () => {
		const old = await start("old");
		const session = await conversation(old);
		const { snapshot } = await backup(old);
		stop(old);
		await restore(pathsOf("new"), snapshot);

		const fresh = await start("new");
		expect(await fresh.memory.restore.run()).toBe(false);
		expect(fresh.memory.restore.asking()).toBe(true);
		expect(fresh.memory.receiving.open()).toBe(false);
		fresh.memory.receiving.putBack(true);
		expect(await fresh.memory.restore.run()).toBe(true);
		expect(await texts(fresh, session)).toEqual([TEXT]);
	});
});
