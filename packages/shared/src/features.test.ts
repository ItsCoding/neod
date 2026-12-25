import { describe, expect, test } from "vitest";
import { FeatureId } from "./features.js";

describe("FeatureId", () => {
	test.each([
		"home",
		"machines",
		"machines.backups",
		"terminal",
		"docker",
		"docker.git",
		"docker.tunnel",
		"docker.nas",
		"docker.backups",
		"settings",
		"settings.network",
		"settings.storage",
		"machines.qemu-log",
		"gateway",
		"assistant",
		"app-login",
		"app-login.provider",
	])("accepts %s", (value) => {
		expect(FeatureId.safeParse(value).success).toBe(true);
	});

	test("rejects unknown features", () => {
		expect(FeatureId.safeParse("cloudflare").success).toBe(false);
	});
});
