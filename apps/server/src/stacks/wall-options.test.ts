import { createRealDocker } from "@neo/host";
import { describe, expect, test } from "vitest";
import { wallOptions } from "./wall-options.js";

describe("how a driver of this server limits Compose", () => {
	test("on unless neo.env says off; where the stacks are is never given whole", () => {
		expect(wallOptions({})).toEqual({ wall: "on" });
		expect(
			wallOptions({
				NEO_COMPOSE_WALL: "off",
				NEO_STACKS_ROOT: "/data/stacks",
				NEO_STACKS_STATE: "/data/state",
			}),
		).toEqual({ wall: "off", wallNever: ["/data/stacks", "/data/state"] });
	});

	test("switched off, a driver says so and tries nothing", async () => {
		const driver = createRealDocker({
			...wallOptions({ NEO_COMPOSE_WALL: "off" }),
			exec: async () => {
				throw new Error("unexpected exec");
			},
		});
		expect(await driver.wall?.()).toEqual({ on: false, why: "off" });
	});
});
