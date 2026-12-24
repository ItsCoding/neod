import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AddMountInput } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { deployedFootprints } from "./footprint.js";
import { StackMounts } from "./mounts.js";
import { fakeNas } from "./nas-test-support.js";
import type { StackRow } from "./store.js";
import {
	inlineInput,
	SIMPLE_COMPOSE,
	type StackHarness,
	stackHarness,
} from "./test-support.js";

// A stack's folder on a share whose server is gone: a look there never ends, and neod goes on answering.

const gone = vi.hoisted(() => ({ folder: "", asked: [] as string[] }));
/** The real timer, kept before a test fakes it: the clock must not run far ahead of the disk. */
const later = globalThis.setTimeout;
vi.mock("node:fs/promises", async (original) => {
	const real = await original<typeof import("node:fs/promises")>();
	return {
		...real,
		statfs: (path: string, ...rest: unknown[]) => {
			if (gone.folder === "" || !String(path).startsWith(gone.folder))
				return real.statfs(path, ...(rest as []));
			gone.asked.push(String(path));
			return new Promise(() => {});
		},
	};
});

let h: StackHarness;
let row: StackRow;

beforeEach(async () => {
	gone.folder = "";
	gone.asked = [];
	h = stackHarness();
	const dir = join(h.dirs.base, "share", "site");
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "compose.yaml"), SIMPLE_COMPOSE);
	await h.service.create(
		inlineInput("site", {
			source: { kind: "directory", path: dir, composeFile: "compose.yaml" },
			compose: undefined,
		}),
	);
	row = h.service.store.byName("site") as StackRow;
});
afterEach(async () => {
	vi.useRealTimers();
	await h.close();
});

/** How `work` ended within `ms` of a clock that the test moves; "waiting" when it has not. */
async function after(work: Promise<unknown>, ms: number): Promise<string> {
	let end = "waiting";
	work.then(
		(value) => {
			end = `gave ${value === null ? "nothing" : "text"}`;
		},
		(error: Error) => {
			end = error.message;
		},
	);
	await vi.advanceTimersByTimeAsync(ms);
	return end;
}

/** A second stack that binds a folder of its own outside the stack's: `bound`. */
async function withBind(name: string): Promise<string> {
	const bound = join(h.dirs.base, "bound", name);
	mkdirSync(bound, { recursive: true });
	await h.service.create(inlineInput(name, { compose: binds(bound) }));
	return bound;
}
const binds = (source: string) =>
	`services:\n  web:\n    image: busybox:1.36\n    volumes:\n      - ${source}:/data\n`;

/** How `work` ends once the clock has moved far enough for any look. */
async function settled(work: Promise<unknown>): Promise<string> {
	let end = "waiting";
	work.then(
		() => {
			end = "done";
		},
		(error: Error) => {
			end = error.message;
		},
	);
	for (let n = 0; n < 1000 && end === "waiting"; n++) {
		await new Promise((turn) => later(turn, 5));
		await vi.advanceTimersByTimeAsync(100);
	}
	return end;
}
const movedClock = () =>
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });

describe("a folder or bind that does not answer", () => {
	test("the check of a compose file that binds it says so and looks no further", async () => {
		const bound = await withBind("media");
		gone.folder = bound;
		movedClock();
		let found: Awaited<ReturnType<typeof h.service.validate>> | undefined;
		await settled(
			h.service
				.validate({ name: "media", text: binds(bound) })
				.then((check) => {
					found = check;
				}),
		);
		expect(found?.issues).toEqual([
			expect.objectContaining({
				code: "nas-down",
				message: expect.stringContaining(`${bound} did not answer`),
			}),
		]);
	});

	test("a file the text includes from a share is asked for before anything follows it", async () => {
		gone.folder = "/mnt/neo/neo-silent-test";
		movedClock();
		let found: Awaited<ReturnType<typeof h.service.validate>> | undefined;
		await settled(
			h.service
				.validate({
					name: "new-one",
					text: `include:\n  - /mnt/neo/neo-silent-test/base.yaml\n${binds("./data")}`,
				})
				.then((check) => {
					found = check;
				}),
		);
		expect(found?.issues).toEqual([
			expect.objectContaining({ code: "nas-down" }),
		]);
	});

	test("what the stack has is not said to be nothing to what acts on it", async () => {
		const bound = await withBind("media");
		gone.folder = bound;
		h.service["analysed"].clear();
		movedClock();
		expect(await settled(h.service.knownServices("media"))).toMatch(
			/did not answer/,
		);
		// the page is still shown
		let page: Awaited<ReturnType<typeof h.service.get>> = null;
		await settled(
			h.service.get("media").then((detail) => {
				page = detail;
			}),
		);
		expect(page).toMatchObject({ services: [], unanswered: bound });
	});

	test("a bind added in the panel: neither there nor missing, and not added anew", async () => {
		// (a panel mount lies below /srv, /mnt or /media; nothing has to be there)
		const bound = "/srv/neo-silent-test/data";
		const panel = new StackMounts({
			db: h.db,
			store: h.service.store,
			docker: h.host.docker,
			storage: fakeNas([], join(h.dirs.base, "nas")),
			volumes: async () => [],
			composeView: async () => ({ services: ["web"], mounts: [] }),
			composeText: (stack) => h.service.composeText(stack),
			overrideText: () => null,
		});
		const add = (target: string) =>
			panel.add({
				name: "site",
				service: "web",
				kind: "bind",
				source: bound,
				target,
				readOnly: false,
			} as AddMountInput);
		await add("/a");
		gone.folder = bound;
		movedClock();
		let exists: (boolean | null)[] = [];
		await settled(
			panel.list("site").then((storage) => {
				exists = storage.mounts.map((m) => m.exists);
			}),
		);
		expect(exists).toEqual([null]);
		expect(await settled(add("/b"))).toMatch(/did not answer/);
		gone.folder = "/mnt/neo/neo-silent-test";
		expect(
			await settled(
				panel.add({
					name: "site",
					service: "web",
					kind: "nas",
					source: "/mnt/neo/neo-silent-test/data",
					target: "/c",
					readOnly: false,
				} as AddMountInput),
			),
		).toMatch(/did not answer/);
	});

	test("a stack that was never deployed: its page is shown, without a command line", async () => {
		gone.folder = h.service.layoutOf(row).projectDir;
		movedClock();
		let commandLine: string | undefined;
		await settled(
			h.service.get("site").then((detail) => {
				commandLine = detail?.commandLine;
			}),
		);
		expect(commandLine).toBe("");
	});

	test("what a stack holds is left out of another's check, not waited on", async () => {
		const bound = await withBind("media");
		const layout = h.service.layoutOf(
			h.service.store.byName("media") as StackRow,
		);
		mkdirSync(layout.neoDir, { recursive: true });
		writeFileSync(
			layout.frozen,
			JSON.stringify({
				services: {
					web: { volumes: [{ type: "bind", source: bound, target: "/data" }] },
				},
			}),
		);
		const footprints = () =>
			deployedFootprints(
				h.service.store,
				{ projects: h.dirs.projects, state: h.dirs.state },
				row,
				{ panelOf: () => [], volumes: async () => [], skipSilent: true },
			);
		expect(await footprints()).toHaveLength(1);
		gone.folder = bound;
		movedClock();
		let left: unknown[] | undefined;
		await settled(
			footprints().then((found) => {
				left = found;
			}),
		);
		expect(left).toEqual([]);
	});
});

describe("a stack whose folder does not answer", () => {
	test("its compose file is refused after a short wait, and one thread waits for it", async () => {
		expect(await h.service.composeText(row)).toBe(SIMPLE_COMPOSE);
		gone.folder = h.service.layoutOf(row).projectDir;
		vi.useFakeTimers();
		expect(await after(h.service.composeText(row), 5_000)).toMatch(
			/compose\.yaml: its folder did not answer within 5 seconds/,
		);
		expect(await after(h.service.composeText(row), 5_000)).toMatch(
			/did not answer/,
		);
		// asked once for both: more questions would take neod's other file threads, one each
		expect(gone.asked).toEqual([join(gone.folder, "compose.yaml")]);
	});

	test("a deploy waits as long as a sleeping disk may need", async () => {
		gone.folder = h.service.layoutOf(row).projectDir;
		vi.useFakeTimers();
		const read = h.service.composeText(row, true);
		expect(await after(read, 20_000)).toBe("waiting");
		expect(await after(read, 20_000)).toMatch(/within 30 seconds/);
	});

	test("its variables are listed without the folder's .env", async () => {
		writeFileSync(
			join(h.service.layoutOf(row).projectDir, ".env"),
			"FROM_FOLDER=1\n",
		);
		const keys = async () =>
			(await h.service.env.list("site")).vars.map((v) => v.key);
		expect(await keys()).toContain("FROM_FOLDER");
		gone.folder = h.service.layoutOf(row).projectDir;
		vi.useFakeTimers();
		const listed = keys();
		await vi.advanceTimersByTimeAsync(10_000);
		expect(await listed).not.toContain("FROM_FOLDER");
	});
});
