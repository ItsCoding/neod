import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
	type MemoryApp,
	message,
	startMemoryApp,
} from "../../test/memory-app.js";

// What the screens ask before "the same computer as …", its undo and "count the answer of now": the change is tried and
// taken back, so that the words before the click follow the same rule as the click.

const REPOSITORY = "https://github.com/example-user/garden";

let dir: string;
let app: MemoryApp;
beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), "neo-memory-links-"));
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

type Links = { same: unknown[]; computers: { id: string; name: string }[] };
const links = () => app.get<Links>("memory.computers.links");
const preview = (change: object) =>
	app.get<unknown[]>("memory.computers.preview", change);

test("says what naming two computers the same holds back, and changes nothing", async () => {
	const laptop = await app.computer("laptop");
	const folder = laptop.folder("garden");
	await folder.answer("yes", { repository: REPOSITORY });
	await folder.send("s1", [message("u1", "look at the shed")]);
	const project = (await app.get<{ id: string }[]>("memory.projects.list"))[0]
		?.id as string;
	const tower = await app.computer("tower");
	await tower.folder("garden", folder.localId).answer("no");
	const change = { type: "same", device: tower.device, as: laptop.device };
	const effect = [
		{ project, device: laptop.device, from: "all", to: "nothing" },
	];
	expect(await preview(change)).toEqual(effect);
	// a look is no decision: nothing of it may come back after a restore
	expect(
		readFileSync(join(dir, "memory-deletions", "decisions.jsonl"), "utf8"),
	).not.toContain('"kind":"same"');
	expect(await links()).toMatchObject({ same: [] });
	expect((await links()).computers.map((c) => c.name).sort()).toEqual([
		"laptop",
		"tower",
	]);

	await app.run("memory.computers.same", {
		device: tower.device,
		as: laptop.device,
	});
	expect(await links()).toMatchObject({
		same: [{ device: tower.device, as: laptop.device }],
	});
	expect(await preview({ ...change, type: "notSame" })).toEqual([
		{ project, device: laptop.device, from: "nothing", to: "all" },
	]);
	// the look did not take the link back
	const noted = () =>
		readFileSync(join(dir, "memory-deletions", "decisions.jsonl"), "utf8");
	expect(noted().match(/"kind":"same"/g)).toHaveLength(1);
	expect(noted()).not.toContain("notSame");
	expect(await links()).toMatchObject({ same: [{ device: tower.device }] });
});

test("says what counting the answer of now gives again, and refuses as the click would", async () => {
	const laptop = await app.computer("laptop", "0".repeat(32));
	const folder = laptop.folder("garden");
	await folder.answer("yes", { repository: REPOSITORY });
	await folder.send("s1", [message("u1", "look at the shed")]);
	const project = (await app.get<{ id: string }[]>("memory.projects.list"))[0]
		?.id as string;
	const again = await app.computer("laptop", "0".repeat(32));
	const next = again.folder("garden", folder.localId);
	await folder.answer("facts");
	app.h.clock.now += 1000;
	// as the plugin does: a new connection says what it remembers before anybody is asked
	await app.post(
		"hello",
		{
			v: 1,
			holds: [
				{ localId: folder.localId, answer: "facts", revision: 2, age: 0 },
			],
			folders: [],
		},
		again.token,
	);
	app.h.clock.now += 1000;
	await next.answer("yes", { repository: REPOSITORY });
	// the computer's row says it is held back
	const held = (
		await app.get<{ id: string; heldBack?: { answer: string }[] }[]>(
			"memory.computers.list",
		)
	).find((c) => c.id === again.device)?.heldBack;
	expect(held).toMatchObject([{ project, answer: "facts" }]);
	expect(
		await preview({ type: "countNow", device: again.device, project }),
	).toEqual(
		expect.arrayContaining([
			{ project, device: laptop.device, from: "facts", to: "all" },
			{ project, device: again.device, from: "facts", to: "all" },
		]),
	);
	// nothing was counted by looking
	expect(
		await preview({ type: "countNow", device: again.device, project }),
	).toHaveLength(2);
	await expect(
		preview({ type: "countNow", device: again.device, project: "none" }),
	).rejects.toThrow();
});
