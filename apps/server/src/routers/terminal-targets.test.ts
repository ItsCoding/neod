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

describe("the terminal targets of this request", () => {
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
