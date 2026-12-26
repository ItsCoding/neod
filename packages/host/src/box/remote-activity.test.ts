import type { BoxActivityReading } from "@neo/shared";
import { describe, expect, test } from "vitest";
import { createRemoteActivity } from "./remote-activity.js";

const container = (id: string, networkMode: string | undefined) => ({
	id,
	name: id,
	stack: null,
	project: null,
	service: null,
	state: "running" as const,
	...(networkMode === undefined ? {} : { networkMode }),
});

describe("the containers of a second box", () => {
	// The process list asks this of every container: without it a box's containers never have a network number.
	test("come with their network mode, as this server's do", async () => {
		const remote = createRemoteActivity();
		remote.take(
			{
				at: 1_000,
				monotonicMs: 1_000,
				containers: [
					container("a", "host"),
					container("b", "bridge"),
					container("c", undefined),
				],
			} as unknown as BoxActivityReading,
			2_000,
		);
		const modes = (await remote.docker.containers()).map(
			(c) => c.security?.networkMode,
		);
		expect(modes).toEqual(["host", "bridge", undefined]);
	});
});
