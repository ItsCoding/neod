import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createRealDocker } from "@neo/host";
import { describe, expect, test } from "vitest";
import { wallJobEnv, wallOptions } from "./wall-options.js";

describe("how a driver of this server limits Compose", () => {
	test("on unless neo.env says off; where the stacks are is never given whole", () => {
		expect(wallOptions({})).toEqual({ wall: "on" });
		expect(
			wallOptions({
				NEO_COMPOSE_WALL: "off",
				NEO_STACKS_ROOT: "/data/stacks",
				NEO_STACKS_STATE: "/data/state",
			}),
		).toEqual({
			wall: "off",
			wallRoots: { stacks: "/data/stacks", state: "/data/state" },
		});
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

describe("what the server hands its jobs", () => {
	test("the switch as written, so that a job reads it as the server does", () => {
		expect(wallJobEnv({ NEO_COMPOSE_WALL: "off" })).toEqual({
			NEO_COMPOSE_WALL: "off",
		});
		expect(wallOptions(wallJobEnv({ NEO_COMPOSE_WALL: "off" }))).toEqual({
			wall: "off",
		});
	});

	test("nothing when neo.env says nothing", () => {
		expect(wallJobEnv({})).toEqual({});
		expect(wallJobEnv({ NEO_COMPOSE_WALL: "" })).toEqual({});
	});

	// main.ts is the one place that starts the job runner of the server
	test("main.ts puts it into the environment of every job", () => {
		const main = readFileSync(
			join(import.meta.dirname, "..", "main.ts"),
			"utf8",
		);
		expect(main).toContain("...wallJobEnv(process.env),");
	});
});
