import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MemoryRow, MemoryStorage } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AT, type MemoryApp, startMemoryApp } from "../../test/memory-app.js";
import { memorySession } from "../db/schema.js";

// The search index in the running app, as on the mock host: the plain store and a stand-in for the model, in process.

let dir: string;
let app: MemoryApp;

beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), "neo-memory-index-"));
	app = await startMemoryApp(join(dir, "memory"));
});
afterEach(async () => {
	await app.h.close();
	rmSync(dir, { recursive: true, force: true });
});

const row = (uuid: string, text: string): MemoryRow => ({
	uuid,
	at: AT,
	kind: "message",
	text,
});
const storage = () => app.get<MemoryStorage>("memory.storage.get");

describe("the search index in the app", () => {
	it("takes in what a computer sends, and says how far it is", async () => {
		const laptop = await app.computer("laptop");
		const code = laptop.folder("demo");
		await code.answer("yes");
		await code.send("ext-1", [
			row("u1", "nginx does not start"),
			row("u2", "the disk is full"),
		]);
		await expect
			.poll(async () => (await storage()).index)
			.toEqual({
				model: { state: "ready", doneBytes: 0, totalBytes: 0 },
				rowsLeft: 0,
				meaningLeft: 0,
				meaningTotal: 2,
				secondsLeft: null,
				paused: null,
				setAside: 0,
			});
		expect((await storage()).indexBytes).toBeGreaterThan(0);
		expect((await storage()).rebuildPercent).toBeNull();
		expect(app.h.db.select().from(memorySession).all()[0]?.indexedRows).toBe(2);
	});
});
