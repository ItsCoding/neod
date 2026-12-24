import type { TerminalTarget } from "@neo/shared";
import { describe, expect, test } from "vitest";
import type { Context } from "../context.js";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { setting } from "../db/schema.js";
import { targetsOf } from "./terminal-targets.js";

const BOX: TerminalTarget = {
	id: "box-0a1b2c3d",
	label: "box-2",
	kind: "box",
	state: "available",
};
const VM: TerminalTarget = {
	id: "dev",
	label: "dev",
	kind: "vm",
	state: "available",
};

function ctx(o: {
	features: string[];
	listed: TerminalTarget[];
	boxes?: boolean;
	/** A second box was added. */
	second?: boolean;
	unreachable?: string[];
}): Context {
	return {
		deps: {
			config: { features: o.features },
			host: {
				terminal: {
					targets: async () => [
						{ id: "host", label: "This host", kind: "host" },
						...o.listed,
					],
				},
			},
		},
		services: o.boxes
			? {
					boxes: {
						terminalBoxes: () => (o.second ? [{}] : []),
						list: () => [],
					},
				}
			: {},
		terminal: { unreachable: () => new Set(o.unreachable ?? []) },
	} as unknown as Context;
}

const SERVER: TerminalTarget = {
	id: "srv-0a1b2c3d",
	label: "web-02",
	kind: "server",
	state: "available",
};

describe("the terminal targets of this request", () => {
	test("a saved server is listed only with terminal.servers, and never counts as a container", async () => {
		for (const features of [["terminal"], ["terminal", "docker"]])
			expect(
				(await targetsOf(ctx({ features, listed: [SERVER] }))).map((t) => t.id),
			).toEqual(["host"]);
		const on = await targetsOf(
			ctx({ features: ["terminal", "terminal.servers"], listed: [SERVER] }),
		);
		expect(on.map((t) => t.id)).toEqual(["host", SERVER.id]);
	});

	test("a server whose last listing failed is unreachable", async () => {
		const [, server] = await targetsOf(
			ctx({
				features: ["terminal", "terminal.servers"],
				listed: [SERVER],
				unreachable: [SERVER.id],
			}),
		);
		expect(server?.state).toBe("unreachable");
	});

	test("a box is listed when boxes exist, with or without machines and containers", async () => {
		const withBoxes = await targetsOf(
			ctx({ features: ["terminal"], listed: [BOX], boxes: true }),
		);
		expect(withBoxes.map((t) => t.id)).toEqual(["host", BOX.id]);
		const all = await targetsOf(
			ctx({
				features: ["terminal", "terminal.vms"],
				listed: [VM, BOX],
				boxes: true,
			}),
		);
		expect(all.map((t) => t.id)).toEqual(["host", "dev", BOX.id]);
	});

	test("without boxes the list is what it was: the host, and machines with their feature", async () => {
		expect(
			(await targetsOf(ctx({ features: ["terminal"], listed: [VM] }))).map(
				(t) => t.id,
			),
		).toEqual(["host"]);
		expect(
			(
				await targetsOf(
					ctx({ features: ["terminal", "terminal.vms"], listed: [VM] }),
				)
			).map((t) => t.id),
		).toEqual(["host", "dev"]);
	});

	test("the host's target says whether a second box was added, also with that box's terminal off", async () => {
		const of = async (second: boolean) =>
			(
				await targetsOf(
					ctx({ features: ["terminal"], listed: [], boxes: true, second }),
				)
			)[0]?.secondBox;
		expect(await of(true)).toBe(true);
		expect(await of(false)).toBeUndefined();
	});

	test("a box the last listing of whose sessions failed is unreachable", async () => {
		const [, box] = await targetsOf(
			ctx({
				features: ["terminal"],
				listed: [BOX],
				boxes: true,
				unreachable: [BOX.id],
			}),
		);
		expect(box?.state).toBe("unreachable");
	});
});

describe("colours", () => {
	const UUID = "0b6f5a1e-2c3d-4e5f-8a9b-0c1d2e3f4a5b";
	const OTHER = "1c7a6b2f-3d4e-4f60-9bac-1d2e3f4a5b6c";
	const vm = (id: string): TerminalTarget => ({
		id,
		label: id,
		kind: "vm",
		state: "available",
	});
	const container = (id: string, box?: "box-0a1b2c3d"): TerminalTarget => ({
		id,
		label: id,
		kind: "container",
		...(box ? { box } : {}),
	});
	const LISTED: TerminalTarget[] = [
		vm("dev"),
		vm("attic-vm"),
		BOX,
		container("aaaaaaaaaaaa"),
		container("bbbbbbbbbbbb", "box-0a1b2c3d"),
		{ ...SERVER, colour: "blue" },
	];

	async function targets(o: {
		second?: boolean;
		local?: { name?: string; color?: string };
		/** Own colours of the machines, as they are listed. */
		own?: Partial<Record<string, string>>;
	}) {
		const db = openDb(":memory:");
		runMigrations(db);
		if (o.local)
			db.insert(setting)
				.values({ key: "look.local", value: o.local, updatedAt: 1 })
				.run();
		const boxes = [
			{ id: "local", color: o.local?.color ?? "blue" },
			...(o.second ? [{ id: "box-0a1b2c3d", color: "teal" }] : []),
		];
		const listed = o.second
			? LISTED
			: LISTED.filter((t) => t.kind !== "box" && !t.box);
		const found = await targetsOf({
			deps: {
				db,
				config: {
					features: ["terminal", "terminal.vms", "docker", "terminal.servers"],
				},
				host: {
					terminal: {
						targets: async () => [
							{ id: "host", label: "This host", kind: "host" },
							...listed,
						],
					},
				},
			},
			services: {
				boxes: { terminalBoxes: () => [], list: () => boxes },
				machines: {
					list: () => [
						{
							id: UUID,
							name: "dev",
							box: "local",
							color: o.own?.dev ?? null,
						},
						{
							id: OTHER,
							name: "attic-vm",
							box: o.second ? "box-0a1b2c3d" : "local",
							color: o.own?.["attic-vm"] ?? null,
						},
					],
				},
			},
			terminal: { unreachable: () => new Set() },
		} as unknown as Context);
		db.$client.close();
		return {
			colours: Object.fromEntries(found.map((t) => [t.id, t.colour])),
			host: found[0],
		};
	}

	test("one box and nothing picked: only a saved server has one", async () => {
		const { colours, host } = await targets({});
		expect(colours).toEqual({
			host: undefined,
			dev: undefined,
			"attic-vm": undefined,
			aaaaaaaaaaaa: undefined,
			[SERVER.id]: "blue",
		});
		expect(host).toEqual({ id: "host", label: "This host", kind: "host" });
	});

	test("a second box: this server and boxes their own, machines and containers their box's", async () => {
		expect((await targets({ second: true })).colours).toEqual({
			host: "blue",
			dev: "blue",
			"attic-vm": "teal",
			[BOX.id]: "teal",
			aaaaaaaaaaaa: "blue",
			bbbbbbbbbbbb: "teal",
			[SERVER.id]: "blue",
		});
	});

	test("a machine's own colour wins over its box's, and is enough to mark the rest", async () => {
		expect((await targets({ own: { dev: "#a1b2c3" } })).colours).toEqual({
			host: "blue",
			dev: "#a1b2c3",
			"attic-vm": "blue",
			aaaaaaaaaaaa: "blue",
			[SERVER.id]: "blue",
		});
	});

	test("a colour picked for this server marks everything on it", async () => {
		expect((await targets({ local: { color: "sand" } })).colours).toEqual({
			host: "sand",
			dev: "sand",
			"attic-vm": "sand",
			aaaaaaaaaaaa: "sand",
			[SERVER.id]: "blue",
		});
	});

	test("this server's own name labels its target; a name alone marks nothing", async () => {
		const { colours, host } = await targets({ local: { name: "Big one" } });
		expect(host).toEqual({ id: "host", label: "Big one", kind: "host" });
		expect(colours.dev).toBeUndefined();
	});
});
