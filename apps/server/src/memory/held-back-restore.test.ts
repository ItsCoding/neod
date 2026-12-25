import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { cp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AttentionItem, MemoryProjectSummary } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
	type MemoryApp,
	message,
	startMemoryApp,
} from "../../test/memory-app.js";

// A hold that began and ended after the backup leaves no trace in the older database. So after a restore, every Yes and
// "Only facts" of a computer of several connections starts anew, and nothing written before is taken. Made-up names only.

const INSTALLATION = "0123456789abcdef0123456789abcdef";
const HOUR = 3_600_000;

let dir: string;
let dataKey: Buffer;
let app: MemoryApp;
let copies = 0;
const memoryDir = () => join(dir, "memory");
const restoredDir = () => `${memoryDir()}-restored`;
const boot = (startAt?: number) =>
	startMemoryApp(memoryDir(), {
		dbPath: join(dir, "neo.db"),
		...(startAt !== undefined && { startAt }),
		appDeps: { dataKey, memory: { dir: memoryDir() } },
	});
beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), "neo-memory-held-restore-"));
	dataKey = randomBytes(32);
	app = await boot();
});
const stop = async () => {
	await app.h.close();
	app.h.db.$client.close();
};
afterEach(async () => {
	await stop();
	rmSync(dir, { recursive: true, force: true });
});

/** A backup of neod as it is now: the database, and the folder of the conversations where there are any. */
async function backup() {
	const db = app.h.db.$client.serialize();
	const files = join(dir, `snapshot-${++copies}`);
	const holds = existsSync(memoryDir());
	if (holds) await cp(memoryDir(), files, { recursive: true });
	return { db, files: holds ? files : undefined };
}

/** neod starts over the older database, an hour later, with the backup's copy of the conversations beside it. */
async function restore(copy: Awaited<ReturnType<typeof backup>>) {
	const later = app.h.clock.now + HOUR;
	await stop();
	const path = join(dir, "neo.db");
	await rm(`${path}-wal`, { force: true });
	await rm(`${path}-shm`, { force: true });
	await writeFile(path, copy.db);
	if (copy.files) await cp(copy.files, restoredDir(), { recursive: true });
	app = await boot(later);
	await expect
		.poll(() => (existsSync(restoredDir()) ? readdirSync(restoredDir()) : []), {
			timeout: 20_000,
		})
		.toEqual([]);
	return later;
}

interface Heard {
	localId: string;
	answer: string | null;
	revision: number;
	yesAt?: number;
	heldBack?: { answer: string };
}

const tick = () => {
	app.h.clock.now += 60_000;
};

/** A connection that answered Yes for a folder; `ask` goes to the app as it runs now. */
async function connection(installation?: string, localId?: string) {
	const made = await app.computer("laptop", installation);
	const first = made.folder("garden", localId);
	const folder = () => ({
		v: 1,
		localId: first.localId,
		name: "garden",
	});
	const hello = async () =>
		(
			(
				await app.post(
					"hello",
					{ v: 1, folders: [{ localId: first.localId, name: "garden" }] },
					made.token,
				)
			).json() as { projects: Heard[] }
		).projects[0] as Heard;
	const answer = (said: string) =>
		app.post("answer", { ...folder(), answer: said }, made.token);
	const send = (yesAt: number | undefined, uuid: string) =>
		app.post(
			"rows",
			{
				v: 1,
				localId: first.localId,
				session: `ext-${uuid}`,
				yesAt,
				rows: [message(uuid, "we plant beans")],
			},
			made.token,
		);
	const project = async () =>
		(await app.get<MemoryProjectSummary[]>("memory.projects.list")).find((p) =>
			p.computers.some((c) => c.device === made.device),
		)?.id as string;
	return {
		device: made.device,
		localId: first.localId,
		hello,
		answer,
		send,
		project,
	};
}

/** Two connections of one computer, each with a project of its own: the folder is no repository. */
async function two() {
	const a = await connection(INSTALLATION);
	await a.answer("yes");
	tick();
	const b = await connection(INSTALLATION, a.localId);
	await b.answer("yes");
	const project = await a.project();
	expect(project).not.toBe(await b.project());
	const yes = await b.hello();
	expect((await b.send(yes.yesAt, "before")).statusCode).toBe(200);
	tick();
	return { a, b, project, yes };
}

/** What `b` had before is no longer taken: its Yes starts at the restore or later. */
async function fromTheRestore(
	b: Awaited<ReturnType<typeof connection>>,
	stale: Heard,
	at: number,
) {
	const now = await b.hello();
	expect(now.answer).toBe("yes");
	expect(now.yesAt ?? 0).toBeGreaterThanOrEqual(at);
	expect(now.revision).toBeGreaterThan(stale.revision);
	expect((await b.send(stale.yesAt, "held")).statusCode).toBe(503);
}

describe("after a restore", () => {
	test("a block on the other connection's project, begun and lifted since the backup, is not sent over", async () => {
		const { b, project, yes } = await two();
		// a computer of one connection stays as it is
		const alone = await connection();
		await alone.answer("yes");
		const single = await alone.hello();
		const copy = await backup();
		tick();
		const block = (blocked: boolean) =>
			app.run("memory.projects.block", { project, blocked });
		await block(true);
		expect((await b.hello()).heldBack).toEqual({ answer: "blocked" });
		tick();
		await block(false);

		const at = await restore(copy);

		await fromTheRestore(b, yes, at);
		expect(await alone.hello()).toEqual(
			expect.objectContaining({
				yesAt: single.yesAt,
				revision: single.revision,
			}),
		);
		const attention = await app.get<AttentionItem[]>("attention.list");
		expect(
			attention.find((a) => a.id === "memory-restore-answers")?.detail,
		).toContain("from the restore on");
		// and only once: another start moves nothing
		const after = await b.hello();
		await stop();
		app = await boot(app.h.clock.now + HOUR);
		expect((await b.hello()).yesAt).toBe(after.yesAt);
	});

	test("a No whose project was deleted since the backup is not sent over", async () => {
		const { a, b, project, yes } = await two();
		const copy = await backup();
		tick();
		await a.answer("no");
		expect((await b.hello()).heldBack?.answer).toBe("no");
		tick();
		await app.confirm();
		await app.run("memory.projects.forget", { project });

		const at = await restore(copy);

		await fromTheRestore(b, yes, at);
	});

	test("a connection made and gone since the backup counts too", async () => {
		const a = await connection(INSTALLATION);
		await a.answer("yes");
		const yes = await a.hello();
		expect((await a.send(yes.yesAt, "before")).statusCode).toBe(200);
		const copy = await backup();
		tick();
		const b = await connection(INSTALLATION, a.localId);
		await b.answer("no");
		expect((await a.hello()).heldBack?.answer).toBe("no");
		tick();
		await app.run("memory.computers.remove", { device: b.device });

		const at = await restore(copy);

		await fromTheRestore(a, yes, at);
	});

	// no conversation in the backup and none taken since: the restore is not seen, the list of decisions is all there is
	test("a lifted block holds the other connections' folder even where the restore goes unseen", async () => {
		const a = await connection(INSTALLATION);
		await a.answer("yes");
		tick();
		const b = await connection(INSTALLATION, a.localId);
		await b.answer("yes");
		const yes = await b.hello();
		const project = await a.project();
		const copy = await backup();
		tick();
		await app.run("memory.projects.block", { project, blocked: true });
		tick();
		const lifted = app.h.clock.now;
		await app.run("memory.projects.block", { project, blocked: false });

		await restore({ db: copy.db, files: undefined });

		await fromTheRestore(b, yes, lifted);
	});
});
