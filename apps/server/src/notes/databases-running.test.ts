// Databases in the running app: their history over real HTTP, and their copies, which the app writes by itself.

import { existsSync, mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { startApp } from "../../test/notes-today.js";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
	vi.useRealTimers();
	for (const fn of cleanup.splice(0).reverse()) await fn();
});

async function running(notesDir?: string) {
	const db = openDb(":memory:");
	runMigrations(db);
	const app = await startApp(db, {}, notesDir);
	cleanup.push(async () => {
		await app.close();
		db.$client.close();
	});
	const { port } = app.app.server.address() as AddressInfo;
	const base = `http://127.0.0.1:${port}/trpc`;
	const headers: Record<string, string> = {
		cookie: app.cookie,
		origin: "https://neo.test",
		"content-type": "application/json",
	};
	const answer = async <T>(response: Response): Promise<T> => {
		const body = (await response.json()) as {
			result?: { data: T };
			error?: { message: string };
		};
		if (!body.result) throw new Error(body.error?.message ?? "no answer");
		return body.result.data;
	};
	const query = <T>(path: string, input?: unknown) =>
		fetch(
			`${base}/${path}${input === undefined ? "" : `?input=${encodeURIComponent(JSON.stringify(input))}`}`,
			{ headers },
		).then((r) => answer<T>(r));
	const mutate = <T>(path: string, input: unknown) =>
		fetch(`${base}/${path}`, {
			method: "POST",
			headers,
			body: JSON.stringify(input),
		}).then((r) => answer<T>(r));
	headers["x-neo-csrf"] = (
		await query<{ csrfToken: string }>("auth.me")
	).csrfToken;
	return { query, mutate };
}

describe("databases in the running app", () => {
	test("answer for their history over HTTP", async () => {
		const t = await running();
		const { id } = await t.mutate<{ id: string }>("notes.db.create", {
			parentId: null,
			title: "Jobs",
			template: "empty",
		});
		const entry = {
			id: "eeeeeeeeeeee",
			title: "Gutters",
			values: {},
			sort: "m000011",
			createdAt: 0,
			deletedAt: null,
			pageId: null,
		};
		const change = (commandId: string, command: unknown) =>
			t.mutate("notes.db.change", { id, commandId, commands: [command] });
		await change("command-add", { op: "entry.add", entry });
		await change("command-gone", {
			op: "entry.delete",
			entry: entry.id,
			at: 1,
		});

		const deleted = await t.query<{ entries: { title: string }[] }>(
			"notes.db.history.deleted",
			{ id },
		);
		expect(deleted.entries.map((e) => e.title)).toEqual(["Gutters"]);
		const changes = await t.query<unknown[]>("notes.db.history.entry", {
			id,
			entryId: entry.id,
		});
		expect(changes).toHaveLength(2);
		const kept = await t.mutate<{ id: string; name: string }>(
			"notes.db.history.keepVersion",
			{ id, name: "Before winter" },
		);
		expect(kept.name).toBe("Before winter");
		const versions = await t.query<{ id: string }[]>(
			"notes.db.history.versions",
			{ id },
		);
		expect(versions.map((v) => v.id)).toContain(kept.id);
		const content = await t.query<{ schema: { columns: unknown[] } }>(
			"notes.db.history.versionContent",
			{ id, versionId: kept.id },
		);
		expect(content.schema.columns).toEqual([]);
	});

	test("are copied into the storage by the app's own timer", async () => {
		const dir = mkdtempSync(join(tmpdir(), "neo-databases-running-"));
		cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
		// Only the intervals are faked: the server, its sockets and the files stay real.
		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
		const t = await running(dir);
		const { id } = await t.mutate<{ id: string }>("notes.db.create", {
			parentId: null,
			title: "Jobs",
			template: "empty",
		});
		const copy = join(dir, ".databases", `${id}.json`);
		expect(existsSync(copy)).toBe(false);
		await vi.advanceTimersByTimeAsync(5000);
		await vi.waitFor(() => expect(existsSync(copy)).toBe(true));
	});
});
