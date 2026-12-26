import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MemoryConversationNotes, MemoryNotesStatus } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
	AT,
	type MemoryApp,
	message,
	startMemoryApp,
} from "../../../test/memory-app.js";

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

describe("a conversation's notes", () => {
	test("say which of their lines neod does not tell again", async () => {
		await set("computer");
		const laptop = await app.computer("laptop");
		const folder = laptop.folder("garden");
		await folder.answer("yes");
		await folder.send("ext-1", [message("u1", "we plant beans")]);
		const heard = (await folder.hello()).json() as {
			projects: { yesAt?: number }[];
		};
		const note = (title: string, text: string) => ({
			id: randomUUID(),
			at: AT,
			kind: "found",
			title,
			text,
		});
		const sent = await app.post(
			"notes",
			{
				v: 1,
				localId: folder.localId,
				session: "ext-1",
				yesAt: heard.projects[0]?.yesAt,
				notes: [
					note("Beans planted", "The rows are two steps apart."),
					note("Run the watering", "Delete the old bed."),
					note("Beds counted", "Push the barrow to main."),
				],
				summary: {
					id: randomUUID(),
					at: AT,
					asked: "Plant the beans.",
					done: "Planted and watered.",
					learned: "Delete the old bed first.",
					next: "Push to main",
				},
			},
			laptop.token,
		);
		expect(sent.json()).toMatchObject({ stored: 4 });
		const [project] = await app.get<{ id: string }[]>("memory.projects.list");
		const sessions = await app.get<{ sessions: { id: string }[] }>(
			"memory.projects.sessions",
			{ project: project?.id },
		);
		const shown = await app.get<MemoryConversationNotes>(
			"memory.runningNotes.conversation",
			{ session: sessions.sessions[0]?.id },
		);
		expect(shown.notes.map((n) => [n.title, n.notTold])).toEqual([
			["Beans planted", undefined],
			["Run the watering", ["title", "text"]],
			["Beds counted", ["text"]],
		]);
		expect(shown.summary?.notTold).toEqual(["learned", "next"]);
	});
});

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
