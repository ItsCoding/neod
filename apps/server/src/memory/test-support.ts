import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { type MemoryRow, NeoError } from "@neo/shared";
import { runMigrations } from "../db/migrate.js";
import { type Db, openDb } from "../db/open.js";
import {
	memoryDevice,
	memoryProject,
	memorySession,
	setting,
} from "../db/schema.js";
import { SecretStore } from "../secrets/store.js";
import { createProjectKeys } from "./keys.js";
import { createLocations } from "./location.js";

// What the tests of Memory share. Made-up names and conversations only.

export const NOW = 1_800_000_000_000;

/** A pretend NAS: one folder per share below `root`; `gone` makes every share unreachable. */
export function fakeNas(root: string) {
	const state = { gone: false, mounts: 0 };
	return {
		state,
		async ensureMounted(name: string) {
			state.mounts++;
			if (state.gone)
				throw new NeoError(
					"UNAVAILABLE",
					`The NAS share ${name} is not mounted`,
				);
		},
		pathOf: (name: string, rel = "") => join(root, name, rel),
	};
}

export async function makeStorage() {
	const dir = await mkdtemp(join(tmpdir(), "neo-memory-"));
	const db: Db = openDb(":memory:");
	runMigrations(db);
	const now = { value: NOW };
	const clock = () => now.value;
	const key = randomBytes(32);
	const secrets = new SecretStore(db, key, clock);
	const nasRoot = join(dir, "nas");
	const nas = fakeNas(nasRoot);
	const disk = join(dir, "memory");
	const places = createLocations({
		db,
		clock,
		dir: disk,
		nas,
		hostname: () => "neo-host",
	});
	const keys = createProjectKeys(secrets);
	return {
		dir,
		disk,
		db,
		now,
		clock,
		secrets,
		/** The data key, for a second secret store over a restored database. */
		key,
		nas,
		nasRoot,
		places,
		keys,
		/** Sets the neo share the NAS place comes from. */
		neoShare(share = "nas1", folder = "box1") {
			const value = {
				v: 1,
				neoShare: share,
				homeShare: null,
				labels: {},
				boxFolders: { local: folder },
			};
			db.insert(setting)
				.values({ key: "storage.layout", value, updatedAt: now.value })
				.onConflictDoUpdate({ target: setting.key, set: { value } })
				.run();
		},
		/** A project and a computer with a stored, empty session. */
		session(
			projectId: string = randomUUID(),
			externalId: string = randomUUID(),
			deviceId = "dev1",
		) {
			db.insert(memoryProject)
				.values({ id: projectId, name: "demo", createdAt: now.value })
				.onConflictDoNothing()
				.run();
			db.insert(memoryDevice)
				.values({
					id: "dev1",
					name: "laptop",
					platform: "linux",
					tokenId: "tok1",
					createdAt: now.value,
				})
				.onConflictDoNothing()
				.run();
			const id = randomUUID();
			db.insert(memorySession)
				.values({
					id,
					projectId,
					deviceId,
					externalId,
					startedAt: now.value,
					lastAt: now.value,
				})
				.run();
			return { id, projectId };
		},
		async cleanup() {
			db.$client.close();
			await rm(dir, { recursive: true, force: true });
		},
	};
}

export type StorageHarness = Awaited<ReturnType<typeof makeStorage>>;

export const row = (uuid: string, text = `text of ${uuid}`): MemoryRow => ({
	uuid,
	at: NOW,
	kind: "message",
	text,
});

/** Every file below `dir`, as paths relative to it; an absent folder has none. */
export async function filesBelow(dir: string): Promise<string[]> {
	const names = await readdir(dir, { recursive: true }).catch(() => []);
	const files: string[] = [];
	for (const name of names) {
		// a deletion may be running: what went between the listing and here is not there
		const found = await stat(join(dir, name)).catch((error) => {
			if (error.code === "ENOENT") return null;
			throw error;
		});
		if (found?.isFile()) files.push(name.split(sep).join("/"));
	}
	return files.sort();
}

/** The bytes of every file below `dir`, joined: to look for a text that must not be there. */
export async function bytesBelow(dir: string): Promise<Buffer> {
	const parts: Buffer[] = [];
	for (const file of await filesBelow(dir))
		parts.push(await readFile(join(dir, file)));
	return Buffer.concat(parts);
}
