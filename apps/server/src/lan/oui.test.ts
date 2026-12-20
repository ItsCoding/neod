import { describe, expect, test } from "vitest";
import { makerOf } from "./oui.js";

describe("makerOf", () => {
	test("a known prefix, in any case and spelling", () => {
		expect(makerOf("3c:22:fb:00:00:13")).toMatch(/^Apple/);
		expect(makerOf("3c-22-fb-00-00-13")).toMatch(/^Apple/);
		expect(makerOf("00:11:32:00:00:03")).toMatch(/^Synology/);
	});
	test("names are at most 40 characters", () => {
		expect((makerOf("f0:9f:c2:00:00:1a") ?? "").length).toBeLessThanOrEqual(40);
	});
	test("a private MAC, an unknown prefix and a bad MAC have none", () => {
		expect(makerOf("da:a1:19:00:00:01")).toBeNull();
		expect(makerOf("fc:ff:ff:00:00:1b")).toBeNull();
		expect(makerOf("nope")).toBeNull();
	});
});
