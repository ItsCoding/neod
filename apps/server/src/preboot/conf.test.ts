import { describe, expect, test } from "vitest";
import { readUnlockConf } from "./conf.js";

const UUID = "0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0";
const good = {
	version: 1,
	partUuid: UUID,
	mapper: "neo-root",
	layout: "fresh",
	sshPort: 2222,
	tailscale: "host",
	iface: "enp0s2",
};

describe("readUnlockConf", () => {
	test("names the device from the partition UUID", () => {
		expect(readUnlockConf(JSON.stringify(good))).toEqual({
			device: `/dev/disk/by-partuuid/${UUID}`,
			mapper: "neo-root",
			layout: "fresh",
		});
	});
	test("knows the in-place layout", () => {
		expect(
			readUnlockConf(JSON.stringify({ ...good, layout: "inplace" })).layout,
		).toBe("inplace");
	});
	test.each([
		["not json", "nope"],
		["an array", "[]"],
		[
			"a path instead of a uuid",
			JSON.stringify({ ...good, partUuid: "../../dev/sda" }),
		],
		[
			"an upper-case uuid",
			JSON.stringify({ ...good, partUuid: UUID.toUpperCase() }),
		],
		["another mapper", JSON.stringify({ ...good, mapper: "evil" })],
		["no uuid", JSON.stringify({ ...good, partUuid: undefined })],
		["a number as uuid", JSON.stringify({ ...good, partUuid: 5 })],
	])("refuses %s", (_n, text) => {
		expect(() => readUnlockConf(text)).toThrow(/unlock config/);
	});
});
