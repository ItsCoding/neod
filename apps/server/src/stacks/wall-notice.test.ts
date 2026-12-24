import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type ComposeProject,
	type WallState,
	wallDeniedError,
} from "@neo/host";
import { AttentionItem } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { stackLayout } from "./layout.js";
import type { WallStack } from "./wall-check.js";
import { WallNotice } from "./wall-notice.js";
import { readWallReport } from "./wall-report.js";

let base: string;
let roots: { projects: string; state: string };
beforeEach(() => {
	base = mkdtempSync(join(tmpdir(), "neo-wall-notice-"));
	roots = { projects: join(base, "projects"), state: join(base, "state") };
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

function onDisk(id: string, name: string): WallStack {
	const stack = { id, name, source: { kind: "inline" as const } };
	const l = stackLayout(roots, stack);
	mkdirSync(l.projectDir, { recursive: true });
	writeFileSync(l.composeFile, "services:\n  web:\n    image: busybox\n");
	return stack;
}

function rig(o: { state?: () => Promise<WallState> } = {}) {
	const stacks = [
		onDisk("abcdefghijkl", "blog"),
		onDisk("bcdefghijklm", "news"),
	];
	const broken = new Set<string>(["news"]);
	/** Stacks whose look fails for a reason that is not the limit's. */
	const silent = new Set<string>();
	const asked: string[] = [];
	let now = 1_000_000;
	let state = o.state ?? (async (): Promise<WallState> => ({ on: true }));
	const report = join(base, "run", "compose-wall.json");
	const notice = new WallNotice({
		docker: {
			wall: () => state(),
			compose: {
				config: async (project: ComposeProject) => {
					asked.push(project.name);
					if (silent.has(project.name)) throw new Error("no answer");
					if (broken.has(project.name))
						throw wallDeniedError({ path: "/srv/x.env" });
					return { model: { services: { web: {} } }, warnings: [] };
				},
			} as never,
		},
		roots,
		stacks: () => stacks,
		work: join(base, "work"),
		reportFile: report,
		clock: () => now,
	});
	return {
		notice,
		stacks,
		broken,
		silent,
		asked,
		report,
		later: () => {
			now += 60_000;
		},
		setState: (next: () => Promise<WallState>) => {
			state = next;
		},
	};
}

const started = async (r: ReturnType<typeof rig>) => {
	r.notice.start();
	await r.notice.settled();
	return r.notice.attention();
};

describe("what Home says about the limit on Compose", () => {
	test("one item per stack it would stop, found in the background", async () => {
		const r = rig();
		r.notice.start();
		expect(r.notice.attention()).toEqual([]);
		await r.notice.settled();
		const items = r.notice.attention();
		expect(items).toEqual([
			{
				id: "compose-wall:news",
				level: "warn",
				title: "Compose cannot open a file that news needs",
				detail: wallDeniedError({ path: "/srv/x.env" }).message,
				href: "/docker/news",
			},
		]);
		for (const item of items) AttentionItem.parse(item);
		expect(r.asked).toEqual(["blog", "news"]);
		expect(readWallReport(r.report)).toEqual({
			state: { on: true },
			at: 1_000_000,
		});
	});

	test("the item goes once its cause is gone, and only that stack is asked again", async () => {
		const r = rig();
		await started(r);
		r.broken.clear();
		r.asked.length = 0;
		r.notice.attention();
		await r.notice.settled();
		expect(r.asked).toEqual([]);
		r.later();
		r.notice.attention();
		await r.notice.settled();
		expect(r.asked).toEqual(["news"]);
		expect(r.notice.attention()).toEqual([]);
		r.later();
		r.notice.attention();
		await r.notice.settled();
		expect(r.asked).toEqual(["news"]);
	});

	test("a removed stack has no item", async () => {
		const r = rig();
		await started(r);
		r.stacks.pop();
		expect(r.notice.attention()).toEqual([]);
	});

	test.each([
		["off", "It is switched off (NEO_COMPOSE_WALL=off in /etc/neo/neo.env)."],
		["sandbox", "The unit neod runs in does not allow it"],
		["kernel", "This server's kernel has no Landlock"],
	] as const)(
		"not limited (%s): one item, no stack is asked",
		async (why, words) => {
			const r = rig({ state: async () => ({ on: false, why }) });
			const items = await started(r);
			expect(items).toHaveLength(1);
			expect(items[0]).toMatchObject({
				id: "compose-wall",
				level: "warn",
				title: "Compose runs without its second protection",
			});
			expect(items[0]?.detail).toContain(words);
			expect(items[0]?.detail).toContain("docs/stack-files.md");
			AttentionItem.parse(items[0]);
			expect(r.asked).toEqual([]);
			expect(readWallReport(r.report)?.state).toEqual({ on: false, why });
			// once it can be done, the stacks are looked at
			r.setState(async () => ({ on: true }));
			r.later();
			r.notice.attention();
			await r.notice.settled();
			expect(r.notice.attention().map((i) => i.id)).toEqual([
				"compose-wall:news",
			]);
		},
	);

	test("no answer is no finding, and it is asked again", async () => {
		const r = rig({
			state: async () => {
				throw new Error("no answer");
			},
		});
		expect(await started(r)).toEqual([]);
		r.setState(async () => ({ on: true }));
		r.later();
		r.notice.attention();
		await r.notice.settled();
		expect(r.notice.attention()).toHaveLength(1);
	});

	test("a stack a look could not reach is asked once more, and only once", async () => {
		const r = rig();
		r.broken.clear();
		r.silent.add("news");
		expect(await started(r)).toEqual([]);
		r.asked.length = 0;
		r.later();
		r.notice.attention();
		await r.notice.settled();
		expect(r.asked).toEqual(["news"]);
		r.later();
		r.notice.attention();
		await r.notice.settled();
		expect(r.asked).toEqual(["news"]);
	});

	test("stopping neod stops the look", async () => {
		const r = rig();
		r.notice.start();
		r.notice.stop();
		await r.notice.settled();
		expect(r.asked.length).toBeLessThan(2);
		r.later();
		r.notice.attention();
		await r.notice.settled();
		expect(r.asked.length).toBeLessThan(2);
	});
});
