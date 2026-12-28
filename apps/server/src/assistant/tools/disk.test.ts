import { NeoError, type ToolRisk } from "@neo/shared";
import { TRPCError } from "@trpc/server";
import { asSchema } from "ai";
import { beforeEach, describe, expect, test } from "vitest";
import {
	createRegistry,
	registerToolModules,
	type ToolCtx,
} from "../registry.js";
import { buildView } from "../views/index.js";
import { diskTools } from "./disk.js";

// disk_usage over a fake caller: what it asks `disk.*` for, and what it tells the model.

type Caller = ToolCtx["caller"];

const GIB = 2 ** 30;

let calls: { name: string; input: unknown }[];
let answers: Record<string, (input: never) => unknown>;
let registry: ReturnType<typeof createRegistry>;

const fs = (mount: string, over: Record<string, unknown> = {}) => ({
	mount,
	device: "",
	fsType: "ext4",
	kind: "local",
	sizeBytes: 100 * GIB,
	usedBytes: 90 * GIB,
	freeBytes: 10 * GIB,
	usedPercent: 90,
	...over,
});
const scanInfo = (over: Record<string, unknown> = {}) => ({
	id: 7,
	root: "/",
	kind: "local",
	startedAt: Date.UTC(2026, 10, 26, 4, 0),
	finishedAt: Date.UTC(2026, 10, 26, 4, 5),
	state: "done",
	totalDisk: 90 * GIB,
	totalSize: 90 * GIB,
	files: 10,
	dirs: 5,
	unreadable: 0,
	error: null,
	...over,
});
const child = (
	name: string,
	disk: number,
	over: Record<string, unknown> = {},
) => ({
	name,
	disk,
	size: disk,
	dir: true,
	...over,
});

function caller(): Caller {
	const call =
		(name: string, fallback: (input: never) => unknown) =>
		async (input: never) => {
			calls.push({ name, input });
			return (answers[name] ?? fallback)(input);
		};
	return {
		disk: {
			filesystems: call("disk.filesystems", () => [
				fs("/"),
				fs("/mnt/neo/media", { kind: "nas", fsType: "nfs", usedPercent: 50 }),
			]),
			latest: call("disk.latest", () => scanInfo()),
			history: call("disk.history", () => [
				{ id: 7, startedAt: 1, finishedAt: 2, state: "done", totalDisk: 1 },
				{ id: 5, startedAt: 1, finishedAt: 2, state: "done", totalDisk: 1 },
			]),
			node: call("disk.node", () => ({
				scan: scanInfo(),
				node: {
					...child("var", 60 * GIB),
					children: [
						child("lib", 50 * GIB),
						child("log", 6 * GIB),
						child("cache", 4 * GIB),
					],
				},
			})),
			owners: call("disk.owners", ({ paths }: { paths: string[] }) =>
				Object.fromEntries(paths.map((p) => [p, []])),
			),
			compare: call("disk.compare", () => []),
		},
	} as unknown as Caller;
}

const toolCtx = (): ToolCtx => ({
	chatId: "chat1",
	runId: "run1",
	signal: new AbortController().signal,
	caller: caller(),
	audit: () => undefined,
	access: () => undefined,
	machines: {
		granted: () => false,
		created: () => undefined,
		active: () => undefined,
		setActive: () => undefined,
	},
	shots: { save: async () => ({ id: "s" }) },
	ownerControls: () => false,
	emit: () => undefined,
	web: { status: () => ({ scope: null, searchesLeft: 0, fetchesLeft: 0 }) },
});

const defOf = () => {
	const def = registry.tool("disk_usage");
	if (!def) throw new Error("no tool disk_usage");
	return def;
};
const run = async (raw: unknown): Promise<string> => {
	const def = defOf();
	return (await def.execute(def.input.parse(raw), toolCtx())).text;
};
const asked = (name: string) =>
	calls.filter((c) => c.name === name).map((c) => c.input);

beforeEach(() => {
	calls = [];
	answers = {};
	registry = createRegistry();
	registerToolModules(registry, {}, [diskTools]);
});

describe("disk_usage", () => {
	test("is a read with an object schema, and bounds its input", () => {
		const def = defOf();
		const risk: ToolRisk =
			typeof def.risk === "function" ? def.risk(def.input.parse({})) : def.risk;
		expect(risk).toBe("read");
		expect((asSchema(def.input).jsonSchema as { type?: string }).type).toBe(
			"object",
		);
		expect(def.input.safeParse({ limit: 0 }).success).toBe(false);
		expect(def.input.safeParse({ limit: 31 }).success).toBe(false);
		expect(def.input.safeParse({ path: "relative" }).success).toBe(false);
		expect(def.input.safeParse({ path: "/a/../b" }).success).toBe(false);
	});

	test("without a path it lists the file systems with their space and when each was last scanned", async () => {
		const out = await run({});
		expect(out).toContain("/ (ext4): 90.0 GiB of 100.0 GiB used (90 %)");
		expect(out).toContain("/mnt/neo/media (nfs, NAS)");
		expect(out).toContain("last scanned 2026-11-26");
		expect(out).toContain("path");
		expect(asked("disk.node")).toEqual([]);
	});

	test("the overview is a grid: each file system with its space and its last scan", async () => {
		const def = defOf();
		const result = await def.execute(def.input.parse({}), toolCtx());
		const view = buildView("list", "disk_usage", result.text, result.facts);
		expect(view).toMatchObject({
			kind: "pairs",
			pairs: expect.arrayContaining([
				{
					name: "/",
					pairs: [
						{ name: "Used", value: "90 GB of 100 GB" },
						{ name: "Free", value: "10 GB" },
						{ name: "Kind", value: "ext4" },
						{ name: "Last scan", value: expect.stringContaining("2026-11-") },
					],
				},
			]),
		});
	});

	test("a file system that was never scanned is said so", async () => {
		answers["disk.latest"] = () => null;
		expect(await run({})).toContain("not scanned yet");
	});

	test("with a path it shows the biggest folders in it, from the scan of the file system that holds it", async () => {
		const out = await run({ path: "/var", limit: 2 });
		expect(asked("disk.latest")).toEqual([{ root: "/" }]);
		expect(asked("disk.node")).toEqual([{ scanId: 7, path: "/var" }]);
		expect(out).toContain("/var: 60.0 GiB on disk");
		expect(out.indexOf("lib")).toBeLessThan(out.indexOf("log"));
		expect(out).toContain("/var/lib");
		expect(out).not.toContain("cache");
		expect(out).toContain("1 more");
	});

	test("the file system with the longest matching mount point is used, not just a prefix of the name", async () => {
		await run({ path: "/mnt/neo/media/films" });
		expect(asked("disk.latest")).toEqual([{ root: "/mnt/neo/media" }]);
		calls = [];
		await run({ path: "/mnt/neo/mediaX" });
		expect(asked("disk.latest")).toEqual([{ root: "/" }]);
	});

	test("owners are asked for the path and the folders shown, and named in the answer", async () => {
		answers["disk.owners"] = () => ({
			"/var/lib": [
				{
					kind: "container",
					container: "jd",
					stack: "dl",
					link: "/docker/dl/storage",
				},
			],
			"/var": [],
		});
		const out = await run({ path: "/var" });
		expect(asked("disk.owners")).toEqual([
			{ paths: ["/var", "/var/lib", "/var/log", "/var/cache"] },
		]);
		expect(out).toContain("used by container jd (stack dl)");
	});

	test("growth against the scan before is listed, largest first", async () => {
		answers["disk.compare"] = () => [
			{
				path: "/var/log",
				name: "log",
				before: 1 * GIB,
				after: 6 * GIB,
				delta: 5 * GIB,
				status: "changed",
			},
			{
				path: "/var/lib",
				name: "lib",
				before: 20 * GIB,
				after: 50 * GIB,
				delta: 30 * GIB,
				status: "changed",
			},
			{
				path: "/var/tmp",
				name: "tmp",
				before: 2 * GIB,
				after: 1 * GIB,
				delta: -1 * GIB,
				status: "changed",
			},
		];
		const out = await run({ path: "/var" });
		expect(asked("disk.compare")).toEqual([
			{ root: "/", fromScanId: 5, toScanId: 7, path: "/var" },
		]);
		expect(out).toContain("Growth since the scan before");
		expect(out.indexOf("+30.0 GiB")).toBeLessThan(out.indexOf("+5.0 GiB"));
		expect(out).not.toContain("tmp");
	});

	test("with only one scan there is no growth section, and no compare is asked", async () => {
		answers["disk.history"] = () => [
			{ id: 7, startedAt: 1, finishedAt: 2, state: "done", totalDisk: 1 },
		];
		const out = await run({ path: "/var" });
		expect(asked("disk.compare")).toEqual([]);
		expect(out).not.toContain("Growth");
	});

	test("a scan that did not finish is said so", async () => {
		answers["disk.latest"] = () => scanInfo({ state: "incomplete" });
		expect(await run({ path: "/var" })).toContain("did not finish");
	});

	test("no scan yet for the file system: it says so and what to do, and asks for nothing else", async () => {
		answers["disk.latest"] = () => null;
		const out = await run({ path: "/var" });
		expect(out).toContain("has not been scanned yet");
		expect(out).toContain("Disk app");
		expect(asked("disk.node")).toEqual([]);
	});

	test("a path that is on no file system the app scans is told as such", async () => {
		answers["disk.filesystems"] = () => [fs("/mnt/data")];
		expect(await run({ path: "/var" })).toContain("not on a file system");
	});

	test("a path the scan does not hold (small, new, or gone) is told as such, not as an error", async () => {
		answers["disk.node"] = () => {
			throw new TRPCError({
				code: "NOT_FOUND",
				message: "Not in this scan",
				cause: new NeoError("NOT_FOUND", "Not in this scan"),
			});
		};
		expect(await run({ path: "/var/nope" })).toContain("is not in the scan");
	});

	test("a file has no folders to list", async () => {
		answers["disk.node"] = () => ({
			scan: scanInfo(),
			node: child("syslog", 2 * GIB, { dir: false }),
		});
		const out = await run({ path: "/var/log/syslog" });
		expect(out).toContain("/var/log/syslog: 2.0 GiB on disk");
		expect(out).toContain("is a file");
	});

	test("what the scan folded into its smaller entries is counted", async () => {
		answers["disk.node"] = () => ({
			scan: scanInfo(),
			node: {
				...child("var", 60 * GIB),
				children: [
					child("lib", 50 * GIB),
					child("(smaller)", 2 * GIB, { dir: false, other: { count: 1234 } }),
				],
			},
		});
		expect(await run({ path: "/var" })).toContain("1234 smaller");
	});
});

describe("the table of disk_usage", () => {
	test("takes a path and its size from the scan, whatever signs the name holds", async () => {
		answers["disk.node"] = () => ({
			scan: scanInfo(),
			node: {
				...child("var", 60 * GIB),
				children: [child("a: 1 GiB", 6 * GIB)],
			},
		});
		const def = defOf();
		const result = await def.execute(
			def.input.parse({ path: "/var" }),
			toolCtx(),
		);
		expect(
			buildView("list", "disk_usage", result.text, result.facts),
		).toMatchObject({ rows: [["/var/a: 1 GiB/", "6 GB"]] });
	});
});
