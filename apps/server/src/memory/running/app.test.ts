import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MemoryNotesStatus } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { type MemoryApp, startMemoryApp } from "../../../test/memory-app.js";

// The setting "Running notes" as the screens set it, and what a computer hears of it. Made-up names only.

let dir: string;
let app: MemoryApp;
beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), "neo-memory-notes-"));
	app = await startMemoryApp(join(dir, "memory"));
});
afterEach(async () => {
	await app.h.close();
	rmSync(dir, { recursive: true, force: true });
});

const status = () => app.get<MemoryNotesStatus>("memory.runningNotes.get");
const set = async (who: string) => {
	await app.confirm();
	return app.run<MemoryNotesStatus>("memory.runningNotes.set", { who });
};
const hello = async (folder: { hello(): Promise<{ json(): unknown }> }) =>
	(await folder.hello()).json() as { runningNotes?: boolean };

describe("the setting", () => {
	test("is off at first, and no computer is told to write", async () => {
		expect(await status()).toEqual({
			who: "off",
			except: [],
			draws: false,
			paused: [],
		});
		const laptop = await app.computer("laptop");
		expect(await hello(laptop.folder("neod"))).not.toHaveProperty(
			"runningNotes",
		);
	});

	test("asks for the password to switch a writer on, not to switch off", async () => {
		for (const who of ["computer", "neod"]) {
			const refused = await app.session.mutate("memory.runningNotes.set", {
				who,
			});
			expect(refused.status).toBe(403);
		}
		expect(await set("computer")).toMatchObject({ who: "computer" });
		// another writer sends more again
		const other = await app.session.mutate("memory.runningNotes.set", {
			who: "neod",
		});
		expect(other.status).toBe(403);
		expect(
			(await app.session.mutate("memory.runningNotes.set", { who: "off" }))
				.status,
		).toBe(200);
		expect((await status()).who).toBe("off");
	});

	test("tells each computer whether it writes, and can except one", async () => {
		const laptop = await app.computer("laptop");
		const tower = await app.computer("tower");
		await set("computer");
		expect((await hello(laptop.folder("neod"))).runningNotes).toBe(true);
		// taking a computer out sends less: no password
		await app.run("memory.runningNotes.except", {
			device: tower.device,
			except: true,
		});
		expect((await status()).except).toEqual([tower.device]);
		expect(await hello(tower.folder("neod"))).not.toHaveProperty(
			"runningNotes",
		);
		expect((await hello(laptop.folder("neod"))).runningNotes).toBe(true);
		const back = await app.session.mutate("memory.runningNotes.except", {
			device: tower.device,
			except: false,
		});
		expect(back.status).toBe(403);
		await app.confirm();
		await app.run("memory.runningNotes.except", {
			device: tower.device,
			except: false,
		});
		expect((await hello(tower.folder("neod"))).runningNotes).toBe(true);
		// with neod writing, no computer is told to
		await set("neod");
		expect(await hello(laptop.folder("neod"))).not.toHaveProperty(
			"runningNotes",
		);
	});

	test("knows no computer it was not told of", async () => {
		const res = await app.session.mutate("memory.runningNotes.except", {
			device: "nothing",
			except: true,
		});
		expect(res.status).toBe(404);
	});
});
