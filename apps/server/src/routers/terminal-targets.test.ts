import type { TerminalTarget } from "@neo/shared";
import { describe, expect, test } from "vitest";
import type { Context } from "../context.js";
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
			? { boxes: { terminalBoxes: () => (o.second ? [{}] : []) } }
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

	// `available` on a machine of a box that is away says that neod still has its address, where a try is worth it
	test("a machine of a box that is away keeps its state when its listing failed", async () => {
		const [, vm] = await targetsOf(
			ctx({
				features: ["terminal", "terminal.vms"],
				listed: [{ ...VM, away: "box-2" }],
				unreachable: [VM.id],
			}),
		);
		expect(vm).toMatchObject({ state: "available", away: "box-2" });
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
