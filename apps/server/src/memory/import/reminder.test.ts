import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { type MemoryApp, startMemoryApp } from "../../../test/memory-app.js";
import { createChatReminder, REMIND_AFTER_MS } from "./reminder.js";

let dir: string;
let app: MemoryApp;
beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), "neo-memory-reminder-"));
	app = await startMemoryApp(join(dir, "memory"), {
		appDeps: {
			dataKey: randomBytes(32),
			memory: { dir: join(dir, "memory") },
		},
	});
});
afterEach(async () => {
	await app.h.close();
	rmSync(dir, { recursive: true, force: true });
});

test("off at first, due a month on, gone for a month once said done or imported", async () => {
	// the procedures answer
	expect(await app.get("memory.imports.reminder")).toEqual({
		on: false,
		due: false,
	});
	await app.run("memory.imports.setReminder", { on: true });
	expect(await app.get("memory.imports.reminder")).toEqual({
		on: true,
		due: false,
	});
	await app.run("memory.imports.reminderDone");

	// time, on a clock of its own
	let now = 1_000_000;
	let imported: number | undefined;
	const reminder = createChatReminder({
		db: app.h.db,
		clock: () => now,
		lastImportAt: () => imported,
	});
	reminder.set(false);
	now += 2 * REMIND_AFTER_MS;
	expect(reminder.status()).toEqual({ on: false, due: false });
	reminder.set(true);
	expect(reminder.attention()).toEqual([]);
	now += REMIND_AFTER_MS;
	expect(reminder.attention()).toMatchObject([
		{ id: "memory-chat-reminder", href: "/memory/import" },
	]);
	reminder.done();
	expect(reminder.status().due).toBe(false);
	now += REMIND_AFTER_MS;
	imported = now - 1000;
	expect(reminder.status().due).toBe(false);
});
