import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NotesStatus } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { setting } from "../db/schema.js";
import { fakeNas } from "../stacks/nas-test-support.js";
import { createNotesFilesService, notesStatus } from "./status.js";
import { chooseNotesShare } from "./storage.js";
import { fakeBind } from "./test-support.js";

let dir = "";
let db: ReturnType<typeof openDb>;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "neo-notes-status-"));
	mkdirSync(join(dir, "mnt", "nas"), { recursive: true });
	db = openDb(":memory:");
	runMigrations(db);
});
afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
});

const make = (
	nasState: "mounted" | "unmounted" = "mounted",
	localDir: string | null = join(dir, "local"),
) => {
	const nas = fakeNas([{ name: "nas", state: nasState }], join(dir, "mnt"));
	const bound = join(dir, "mnt", "nas", "neo-notes");
	mkdirSync(bound, { recursive: true });
	return {
		nas,
		service: createNotesFilesService({
			db,
			nas,
			bind: fakeBind(bound),
			localDir,
			clock: () => 1000,
			tree: { nodes: () => [], get: () => null },
			content: { slateJson: async () => null },
		}),
	};
};

describe("notesStatus", () => {
	test("local storage: kind, warning, free bytes, no files yet", async () => {
		const { service } = make();
		await service.backup.flushAll();
		const status = await service.status();
		expect(NotesStatus.safeParse(status).success).toBe(true);
		expect(status).toMatchObject({
			storage: { kind: "local", share: null, freeBytes: null },
			backup: { lastOk: null, lastError: null, pending: 0 },
			filesBytes: 0,
		});
		expect(status.storage.warning).toMatch(/this machine/);
	});

	test("a mounted share: kind nas with the share name and its free space", async () => {
		const { nas, service } = make();
		await chooseNotesShare({ db, nas }, "nas", 1);
		const status = await service.status();
		expect(status.storage).toMatchObject({
			kind: "nas",
			share: "nas",
			warning: null,
		});
		expect(NotesStatus.safeParse(status).success).toBe(true);
	});

	test("a chosen share that is down reports down, with the reason and no free space", async () => {
		const { service } = make("unmounted");
		db.insert(setting)
			.values({ key: "notes.storage", value: { share: "nas" }, updatedAt: 1 })
			.run();
		const status = await service.status();
		expect(status.storage).toMatchObject({
			kind: "down",
			share: "nas",
			freeBytes: null,
		});
		expect(status.storage.warning).toMatch(/not mounted/);
	});

	test("unconfigured when there is neither a share nor a local directory", async () => {
		const { service } = make("mounted", null);
		expect((await service.status()).storage).toMatchObject({
			kind: "unconfigured",
			share: null,
		});
	});

	test("the backup state and the attachment total come from their owners", async () => {
		const deps = {
			db,
			nas: null,
			localDir: join(dir, "local"),
			attachments: { filesBytes: () => 1234 },
			backup: { status: () => ({ lastOk: 5, lastError: "boom", pending: 2 }) },
		};
		const status = await notesStatus(deps);
		expect(status.filesBytes).toBe(1234);
		expect(status.backup).toEqual({ lastOk: 5, lastError: "boom", pending: 2 });
	});
});

describe("createNotesFilesService", () => {
	test("exports the pieces the controller wires", () => {
		const { service } = make();
		expect(typeof service.attachments.store).toBe("function");
		expect(typeof service.backup.schedule).toBe("function");
		expect(typeof service.resolveRoot).toBe("function");
	});
});
