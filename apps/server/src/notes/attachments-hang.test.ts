import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { note } from "../db/schema.js";
import { AttachmentFailure, createAttachments } from "./attachments.js";

// A hung NFS server never answers `open`. The mock below plays that server for the files folder only.
const hooks = vi.hoisted(() => ({
	open: null as null | ((path: string, ...rest: unknown[]) => Promise<unknown>),
	real: null as null | ((...args: unknown[]) => Promise<unknown>),
}));
vi.mock("node:fs/promises", async (importOriginal) => {
	const real = await importOriginal<typeof import("node:fs/promises")>();
	hooks.real = real.open as unknown as (...args: unknown[]) => Promise<unknown>;
	return {
		...real,
		open: (path: string, ...rest: unknown[]) =>
			hooks.open
				? hooks.open(path, ...rest)
				: (real.open as (...a: unknown[]) => Promise<unknown>)(path, ...rest),
	};
});

const PNG = Buffer.concat([
	Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
	Buffer.alloc(64, 7),
]);
const NOTE = "abcde1234567";

let dir = "";
let db: ReturnType<typeof openDb>;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "neo-notes-hang-"));
	db = openDb(":memory:");
	runMigrations(db);
	db.insert(note)
		.values({
			id: NOTE,
			parentId: null,
			kind: "page",
			title: NOTE,
			sort: 0,
			createdAt: 1,
			updatedAt: 1,
			trashedAt: null,
		})
		.run();
});
afterEach(() => {
	hooks.open = null;
	rmSync(dir, { recursive: true, force: true });
});

describe("reads while the share hangs", () => {
	test("at most maxShareIo opens are ever stuck; the rest fail with 503 and the slots come back when the calls do", async () => {
		const root = join(dir, "notes");
		const att = createAttachments({
			db,
			clock: () => 1_000_000,
			root: async () => ({ kind: "local", root }),
			limits: { maxShareIo: 2, maxFilesPerMinute: 99 },
			fileDeadlineMs: 60,
		});
		const info = await att.store({
			noteId: NOTE,
			name: "a.png",
			size: PNG.length,
			stream: Readable.from([PNG]),
		});
		const release: Array<() => void> = [];
		let stuck = 0;
		hooks.open = (path, ...rest) => {
			if (!path.includes("/files/"))
				return (hooks.real as (...a: unknown[]) => Promise<unknown>)(
					path,
					...rest,
				);
			stuck++;
			return new Promise((resolve) => {
				release.push(() =>
					resolve(
						(hooks.real as (...a: unknown[]) => Promise<unknown>)(
							path,
							...rest,
						),
					),
				);
			});
		};
		// a note with many images: eight reads at once
		const results = await Promise.allSettled(
			Array.from({ length: 8 }, () => att.open(info.fileId)),
		);
		expect(stuck).toBe(2);
		for (const r of results) {
			expect(r.status).toBe("rejected");
			expect((r as PromiseRejectedResult).reason).toBeInstanceOf(
				AttachmentFailure,
			);
			expect((r as PromiseRejectedResult).reason.status).toBe(503);
		}
		// still stuck: another read does not start a third call
		await expect(att.open(info.fileId)).rejects.toMatchObject({ status: 503 });
		expect(stuck).toBe(2);
		// the server answers: the slots are free again
		for (const f of release) f();
		await new Promise((r) => setTimeout(r, 30));
		hooks.open = null;
		const opened = await att.open(info.fileId);
		opened.stream.destroy();
	});
});
