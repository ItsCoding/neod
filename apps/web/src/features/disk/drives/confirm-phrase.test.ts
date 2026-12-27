import { describe, expect, test } from "vitest";
import { confirmPhrase } from "./format";

describe("what is typed before a drive is changed for good", () => {
	test("a drive that holds files asks for erase and its name", () => {
		expect(
			confirmPhrase({ path: "/dev/sdb", partitions: [{ fsType: "ext4" }] })
				.phrase,
		).toBe("erase sdb");
	});

	test("an empty drive asks for its name", () => {
		for (const partitions of [[], [{ fsType: null }]])
			expect(confirmPhrase({ path: "/dev/sdb", partitions }).phrase).toBe(
				"sdb",
			);
	});
});
