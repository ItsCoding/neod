import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
	AttentionItem,
	MemoryComputer,
	MemoryProjectSummary,
} from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
	type MemoryApp,
	message,
	startMemoryApp,
} from "../../test/memory-app.js";
import { memorySession } from "../db/schema.js";

// A computer says Yes on a new connection while an older one of the same computer said No or "Only facts": neod holds it
// back, and says so wherever that answer is seen, until the owner decides. Made-up names only.

let dir: string;
let app: MemoryApp;
beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), "neo-memory-held-back-"));
	app = await startMemoryApp(join(dir, "memory"));
});
afterEach(async () => {
	await app.h.close();
	rmSync(dir, { recursive: true, force: true });
});

const INSTALLATION = "0123456789abcdef0123456789abcdef";
const REPOSITORY = "https://git.example.com/u/garden";

interface Heard {
	answer: string | null;
	heldBack?: { answer: string; at: number };
}

/** A computer said `earlier` over a connection that is then removed, and Yes over the next one. */
async function reconnected(earlier: "no" | "facts" | "yes") {
	const laptop = await app.computer("laptop", INSTALLATION);
	const from = laptop.folder("garden");
	await from.answer("yes", { repository: REPOSITORY });
	app.h.clock.now += 60_000;
	await from.answer(earlier);
	const said = app.h.clock.now;
	app.h.clock.now += 60_000;
	await app.run("memory.computers.remove", { device: laptop.device });
	const again = await app.computer("laptop", INSTALLATION);
	const folder = again.folder("garden", from.localId);
	const answered = (
		await folder.answer("yes", { repository: REPOSITORY })
	).json() as Heard;
	const hello = async () =>
		((await folder.hello()).json() as { projects: Heard[] })
			.projects[0] as Heard;
	const projects = () =>
		app.get<MemoryProjectSummary[]>("memory.projects.list");
	const shown = async () => {
		const computers = await app.get<MemoryComputer[]>("memory.computers.list");
		const attention = await app.get<AttentionItem[]>("attention.list");
		return {
			project: (await projects())
				.flatMap((p) => p.computers)
				.find((c) => c.device === again.device)?.heldBack,
			computer: computers.find((c) => c.id === again.device)?.heldBack,
			attention: attention.find((a) => a.id === "memory-held-back"),
		};
	};
	const project = (await projects()).find((p) =>
		p.computers.some((c) => c.device === again.device),
	);
	const send = async (externalId: string, uuid: string) =>
		(
			await folder.send(externalId, [message(uuid, "we plant beans")])
		).json() as Record<string, unknown>;
	return {
		again,
		answered,
		hello,
		send,
		shown,
		said,
		project: project?.id as string,
	};
}

describe("an answer held back", () => {
	test.each(["no", "facts"] as const)(
		"is said in every reply and view: an earlier %s",
		async (earlier) => {
			const { answered, hello, shown, said, project } =
				await reconnected(earlier);
			const held = { answer: earlier, at: said };
			// the computer's own answer stays what it is: it is not made to take the other one for its own
			expect(answered).toMatchObject({ answer: "yes", heldBack: held });
			expect(await hello()).toMatchObject({ answer: "yes", heldBack: held });
			const views = await shown();
			expect(views.project).toEqual(held);
			expect(views.computer).toEqual([{ project, ...held }]);
			expect(views.attention).toMatchObject({
				level: "warn",
				href: "/memory/computers",
			});
		},
	);

	test.each(["no", "facts"] as const)(
		"refuses the rows of an earlier %s, and does not say it of this connection",
		async (earlier) => {
			const { send, said } = await reconnected(earlier);
			expect(await send("ext-new", "u9")).toEqual({
				stop: true,
				answer: "yes",
				heldBack: { answer: earlier, at: said },
			});
			expect(app.h.db.select().from(memorySession).all()).toEqual([]);
		},
	);

	test.each(["no", "facts"] as const)(
		"after an earlier %s is gone once the owner counts the new answer",
		async (earlier) => {
			const { again, hello, send, shown, project } = await reconnected(earlier);
			await app.confirm();
			await app.run("memory.computers.countNow", {
				device: again.device,
				project,
			});
			expect((await hello()).heldBack).toBeUndefined();
			expect(await send("ext-new", "u9")).toMatchObject({ stored: 1 });
			expect(await shown()).toEqual({
				project: undefined,
				computer: undefined,
				attention: undefined,
			});
		},
	);

	test("is gone once the owner answers No for that connection too", async () => {
		const { again, hello, shown, project } = await reconnected("no");
		await app.run("memory.projects.setAnswer", {
			project,
			device: again.device,
			answer: "no",
		});
		expect((await hello()).heldBack).toBeUndefined();
		expect((await shown()).attention).toBeUndefined();
	});

	test("is not there where nothing holds back", async () => {
		const { answered, shown } = await reconnected("yes");
		expect(answered.heldBack).toBeUndefined();
		expect(await shown()).toEqual({
			project: undefined,
			computer: undefined,
			attention: undefined,
		});
	});
});

// The No after the Yes: two connections of one computer that both live. Whatever ends the hold starts the held one's Yes
// anew, so that the computer passes over what it wrote meanwhile.
describe("a hold that ends", () => {
	interface View extends Heard {
		yesAt?: number;
		revision: number;
		older: boolean | null;
		saidNo?: true;
	}
	const tick = () => {
		app.h.clock.now += 60_000;
	};

	/** `a` and `b` have a Yes for the same folder; with `linked`, only by the owner's word. */
	async function two(options: { repository?: string; linked?: boolean } = {}) {
		const { repository, linked } = { repository: REPOSITORY, ...options };
		const id = linked ? undefined : INSTALLATION;
		const one = await app.computer("laptop", id);
		const other = await app.computer("laptop again", id);
		if (linked)
			await app.run("memory.computers.same", {
				device: other.device,
				as: one.device,
			});
		const a = one.folder("garden");
		const b = other.folder("garden", a.localId);
		const extra = repository ? { repository } : {};
		await a.hello();
		await a.answer("yes", extra);
		tick();
		await b.hello();
		await b.answer("yes", { ...extra, older: true });
		const hello = async () =>
			((await b.hello()).json() as { projects: View[] }).projects[0] as View;
		const projectOf = async (device: string) =>
			(await app.get<MemoryProjectSummary[]>("memory.projects.list")).find(
				(p) => p.computers.some((c) => c.device === device),
			)?.id as string;
		return {
			a,
			b,
			one,
			other,
			hello,
			before: await hello(),
			project: await projectOf(other.device),
			oldProject: await projectOf(one.device),
			extra,
		};
	}

	/** The Yes `b` had is not the one it has now: it began when the hold ended. */
	async function anew(w: Awaited<ReturnType<typeof two>>, ended: number) {
		const after = await w.hello();
		expect(after.heldBack).toBeUndefined();
		expect(after.answer).toBe(w.before.answer);
		expect(after.yesAt).toBeGreaterThanOrEqual(ended);
		expect(after.revision).toBeGreaterThan(w.before.revision);
		expect(after.older).toBeNull();
		// a delivery that names the earlier Yes is not taken
		const stale = await app.post(
			"rows",
			{
				v: 1,
				localId: w.b.localId,
				session: "ext-stale",
				yesAt: w.before.yesAt,
				rows: [message("s1", "we plant beans")],
			},
			w.other.token,
		);
		expect(stale.statusCode).toBe(503);
		// and it is the same from then on
		tick();
		expect((await w.hello()).yesAt).toBe(after.yesAt);
	}

	const ways = {
		"the owner counts the answer of now": async (
			w: Awaited<ReturnType<typeof two>>,
		) => {
			await w.b.answer("yes", w.extra);
			tick();
			await app.confirm();
			await app.run("memory.computers.countNow", {
				device: w.other.device,
				project: w.project,
			});
		},
		"the owner answers Yes for the other connection in neod": async (
			w: Awaited<ReturnType<typeof two>>,
		) => {
			await app.confirm();
			await app.run("memory.projects.setAnswer", {
				project: w.oldProject,
				device: w.one.device,
				answer: "yes",
			});
		},
		"the other connection says Yes": async (
			w: Awaited<ReturnType<typeof two>>,
		) => {
			await w.a.answer("yes", w.extra);
		},
	};

	for (const earlier of ["no", "facts"] as const)
		test.each(Object.keys(ways) as (keyof typeof ways)[])(
			`after ${earlier === "no" ? "a No" : "Only facts"}, by this: %s`,
			async (way) => {
				const w = await two();
				tick();
				await w.a.answer(earlier);
				expect((await w.hello()).heldBack?.answer).toBe(earlier);
				tick();
				const ended = app.h.clock.now;
				await ways[way](w);
				await anew(w, ended);
			},
		);

	test("by taking back that the two are one computer", async () => {
		const w = await two({ linked: true });
		tick();
		await w.a.answer("no");
		expect((await w.hello()).heldBack?.answer).toBe("no");
		tick();
		const ended = app.h.clock.now;
		await app.confirm();
		await app.run("memory.computers.notSame", {
			device: w.other.device,
			as: w.one.device,
		});
		await anew(w, ended);
	});

	test("by deleting the other connection's project as a whole", async () => {
		const w = await two({ repository: "" });
		expect(w.oldProject).not.toBe(w.project);
		tick();
		await w.a.answer("no");
		tick();
		const ended = app.h.clock.now;
		await app.confirm();
		await app.run("memory.projects.forget", { project: w.oldProject });
		await anew(w, ended);
	});

	test("is told as a No where one held in between, and not where Only facts did", async () => {
		const w = await two();
		expect(w.before.saidNo).toBeUndefined();
		tick();
		await w.a.answer("facts");
		await w.hello();
		await w.a.answer("yes", w.extra);
		expect((await w.hello()).saidNo).toBeUndefined();
		// this computer hears nothing while it holds
		await w.a.answer("no");
		tick();
		await w.a.answer("yes", w.extra);
		expect((await w.hello()).saidNo).toBe(true);
	});

	test("is told as a No after a No in neod that the computer never heard", async () => {
		const w = await two({ repository: "" });
		for (const answer of ["no", "yes"]) {
			tick();
			await app.confirm();
			await app.run("memory.projects.setAnswer", {
				project: w.project,
				device: w.other.device,
				answer,
			});
		}
		expect((await w.hello()).saidNo).toBe(true);
	});

	// a folder that is no repository: the two are two projects, and a block of one holds the other
	test("by lifting a block on the other connection's project, which holds with its own words", async () => {
		const w = await two({ repository: "" });
		expect(w.oldProject).not.toBe(w.project);
		tick();
		await app.run("memory.projects.block", {
			project: w.oldProject,
			blocked: true,
		});
		const held = await w.hello();
		expect(held.answer).toBe("yes");
		expect(held.heldBack).toEqual({ answer: "blocked" });
		// never a bare No to a connection whose own answer is Yes
		const rows = await app.post(
			"rows",
			{
				v: 1,
				localId: w.b.localId,
				session: "ext-1",
				yesAt: held.yesAt,
				rows: [message("s2", "we plant beans")],
			},
			w.other.token,
		);
		expect(rows.json()).toEqual({
			stop: true,
			answer: "yes",
			heldBack: { answer: "blocked" },
		});
		const computers = await app.get<MemoryComputer[]>("memory.computers.list");
		expect(computers.find((c) => c.id === w.other.device)?.heldBack).toEqual([
			{ project: w.project, answer: "blocked" },
		]);
		const projects = await app.get<MemoryProjectSummary[]>(
			"memory.projects.list",
		);
		expect(
			projects
				.find((p) => p.id === w.project)
				?.computers.find((c) => c.device === w.other.device)?.heldBack,
		).toEqual({ answer: "blocked" });
		const attention = await app.get<AttentionItem[]>("attention.list");
		expect(attention.find((a) => a.id === "memory-held-blocked")).toMatchObject(
			{ level: "warn", href: "/memory/projects" },
		);
		// the other way out, for an owner who means the block to stay
		expect(
			attention.find((a) => a.id === "memory-held-blocked")?.detail,
		).toContain("answer No for that folder");
		expect(attention.find((a) => a.id === "memory-held-back")).toBeUndefined();
		// a click cannot count anything over a block
		await w.b.answer("yes");
		await app.confirm();
		await expect(
			app.run("memory.computers.countNow", {
				device: w.other.device,
				project: w.project,
			}),
		).rejects.toThrow("No on all computers");
		tick();
		const ended = app.h.clock.now;
		await app.run("memory.projects.block", {
			project: w.oldProject,
			blocked: false,
		});
		await anew(w, ended);
	});
});
