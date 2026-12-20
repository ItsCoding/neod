import { describe, expect, test } from "vitest";
import { z } from "zod";
import { NetflowsTestEnv } from "./test-env.js";

const Env = z.object(NetflowsTestEnv);

describe("the test-only variables of the Network tab (R5)", () => {
	test("well-formed values are read", () => {
		expect(
			Env.parse({
				NEO_GEOIP_DIR: "/tmp/geo",
				NEO_NETFLOWS_LEARNING_MS: "1500",
			}),
		).toEqual({ NEO_GEOIP_DIR: "/tmp/geo", NEO_NETFLOWS_LEARNING_MS: 1500 });
	});

	test("NEO_MOCK_FLOWS reads e2e; any other value (1, true, empty) is read as not set, not an error (M2)", () => {
		expect(Env.parse({ NEO_MOCK_FLOWS: "e2e" })).toEqual({
			NEO_MOCK_FLOWS: "e2e",
		});
		for (const bad of ["1", "true", "", "E2E"])
			expect(Env.parse({ NEO_MOCK_FLOWS: bad })).toEqual({});
	});

	test("a malformed value is read as not set: it does not stop neod on a real host", () => {
		expect(
			Env.parse({ NEO_GEOIP_DIR: "", NEO_NETFLOWS_LEARNING_MS: "0" }),
		).toEqual({});
		expect(Env.parse({ NEO_NETFLOWS_LEARNING_MS: "soon" })).toEqual({});
		expect(Env.parse({})).toEqual({});
	});
});
