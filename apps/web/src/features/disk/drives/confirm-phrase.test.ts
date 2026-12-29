import { describe, expect, test } from "vitest";
import { confirmPhrase } from "./format";

describe("what is typed before a drive is changed for good", () => {
	test("a drive that is not blank asks for erase and its name, also one with no file system", () => {
		for (const drive of [
			{ table: "gpt", partitions: [{ fsType: "ext4" }] },
			{ table: "gpt", partitions: [{ fsType: null }] },
			{ table: "gpt", partitions: [] },
			{ table: null, partitions: [{ fsType: "vfat" }] },
		])
			expect(confirmPhrase({ path: "/dev/sdb", ...drive }).phrase).toBe(
				"erase sdb",
			);
	});

	test("a blank drive asks for its name", () => {
		expect(
			confirmPhrase({ path: "/dev/sdb", table: null, partitions: [] }).phrase,
		).toBe("sdb");
	});
});
