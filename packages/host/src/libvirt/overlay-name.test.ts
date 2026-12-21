import { describe, expect, test } from "vitest";
import { isNeoOverlay, overlayIdOf, overlayName } from "./overlay-name.js";

describe("overlay names", () => {
	test("a backup layer is the disk's name without its extension, a marker and the run id", () => {
		expect(overlayName("dev-disk0.qcow2", "abc123def456", ".neo-bk-")).toBe(
			"dev-disk0.neo-bk-abc123def456.qcow2",
		);
		expect(overlayName("dev-disk0.img", "0f1e-2d3c", ".neo-au-")).toBe(
			"dev-disk0.neo-au-0f1e-2d3c.qcow2",
		);
	});

	test.each([".neo-bk-", ".neo-au-"] as const)(
		"%s names round-trip",
		(marker) => {
			const name = overlayName("m-disk1.qcow2", "abc123def456", marker);
			expect(overlayIdOf(name)).toEqual({ marker, id: "abc123def456" });
			expect(isNeoOverlay(name)).toBe(true);
		},
	);

	test("a file on top of a layer, or any other volume, is not exactly a layer", () => {
		expect(overlayIdOf("m-disk1.neo-bk-abc123def456.mine.qcow2")).toBeNull();
		expect(overlayIdOf("m-disk1.qcow2")).toBeNull();
		expect(overlayIdOf("m-disk1.neo-xx-abc123def456.qcow2")).toBeNull();
	});

	test("isNeoOverlay knows both markers, plain volumes and null", () => {
		expect(isNeoOverlay("m.neo-bk-abc123def456.mine.qcow2")).toBe(true);
		expect(isNeoOverlay("m-disk1.qcow2")).toBe(false);
		expect(isNeoOverlay(null)).toBe(false);
	});
});
