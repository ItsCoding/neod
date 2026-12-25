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
