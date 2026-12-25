import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MemoryTimelineEntry } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
	type MemoryApp,
	message,
	startMemoryApp,
} from "../../test/memory-app.js";
import { createSendable } from "./activity/sendable.js";
import { githubRepos } from "./github/repos.js";
import { mayWrite, mayWriteFrom } from "./pages/input.js";

// What a computer sent, at the doors through which it leaves neod for somebody else's service: the week answer and the
// pages (a model), and the look-up at GitHub. A computer connected again, or one the owner named the same, holds back the
// strictest of what its connections say, until the owner counts its present answer or takes the link back.

const REPOSITORY = "https://github.com/example-user/garden";
const INSTALLATION = "0123456789abcdef0123456789abcdef";

let dir: string;
let app: MemoryApp;
beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), "neo-memory-join-doors-"));
	app = await startMemoryApp(join(dir, "memory"), {
		appDeps: {
			dataKey: randomBytes(32),
			memory: { dir: join(dir, "memory") },
		},
	});
	await app.confirm();
});
afterEach(async () => {
	await app.h.close();
	rmSync(dir, { recursive: true, force: true });
});

/** What of the computer's conversation `device` sent goes, and whether neod asks about the project's repository. */
function doors(project: string, device: string) {
	const entry: MemoryTimelineEntry = {
		kind: "session",
		at: 1,
		lastAt: 2,
		project,
		device,
		session: "s1",
		key: "claude-1",
		title: "Raise the beds",
		tokens: 10,
		model: null,
		late: null,
	};
	const week = createSendable(app.h.db)(entry);
	return {
		week: week?.title ?? null,
		pagesFrom: mayWriteFrom(app.h.db, project, device),
		pages: mayWrite(app.h.db, project),
		github: githubRepos(app.h.db).some((r) => r.project === project),
	};
}
const OPEN = {
	week: "Raise the beds",
	pagesFrom: true,
	pages: true,
	github: true,
};

/** A computer that answered Yes for its folder and sent a conversation. */
async function first() {
	const laptop = await app.computer("laptop", INSTALLATION);
	const folder = laptop.folder("garden");
	await folder.answer("yes", { repository: REPOSITORY });
	await folder.send("s1", [message("u1", "look at the shed")]);
	const project = (await app.get<{ id: string }[]>("memory.projects.list"))[0]
		?.id as string;
	return { laptop, folder, project };
}

describe("a computer connected again", () => {
	test.each([
		["no", { week: null, pagesFrom: false, pages: false, github: false }],
		["facts", { week: "", pagesFrom: true, pages: true, github: false }],
	])(
		"holds back what it said before (%s), until the owner counts its present answer",
		async (before, held) => {
			const { laptop, folder, project } = await first();
			expect(doors(project, laptop.device)).toEqual(OPEN);
			await folder.answer(before);
			await app.run("memory.computers.remove", { device: laptop.device });
			app.h.clock.now += 1000;
			const again = await app.computer("laptop", INSTALLATION);
			// as the plugin does: it says what it remembers at hello, before anybody is asked anything
			const hello = await app.post(
				"hello",
				{
					v: 1,
					holds: [
						{ localId: folder.localId, answer: before, revision: 2, age: 0 },
					],
					folders: [],
				},
				again.token,
			);
			expect(hello.statusCode).toBe(200);
			await again
				.folder("garden", folder.localId)
				.answer("yes", { repository: REPOSITORY });
			expect(doors(project, laptop.device)).toEqual(held);
			await app.confirm();
			await app.run("memory.computers.countNow", {
				device: again.device,
				project,
			});
			expect(doors(project, laptop.device)).toEqual(OPEN);
		},
	);
});

test("a computer the owner named the same holds back until the link is taken back", async () => {
	const { laptop, folder, project } = await first();
	const tower = await app.computer("tower");
	await tower.folder("garden", folder.localId).answer("no");
	expect(doors(project, laptop.device)).toEqual(OPEN);
	await app.run("memory.computers.same", {
		device: tower.device,
		as: laptop.device,
	});
	expect(doors(project, laptop.device)).toMatchObject({
		week: null,
		pagesFrom: false,
		github: false,
	});
	await app.confirm();
	await app.run("memory.computers.notSame", {
		device: tower.device,
		as: laptop.device,
	});
	expect(doors(project, laptop.device)).toEqual(OPEN);
});
