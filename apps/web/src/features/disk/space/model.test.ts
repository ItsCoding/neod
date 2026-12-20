import type { DiskNode } from "@neo/shared";
import { describe, expect, it } from "vitest";
import { entriesOf } from "./model";

const more = (count: number): DiskNode => ({
	name: `${count} smaller items`,
	disk: 1,
	size: 1,
	dir: false,
	other: { count },
});
const folder = (children: DiskNode[]): DiskNode => ({
	name: "x",
	disk: 100,
	size: 100,
	dir: true,
	children,
});

describe("entriesOf", () => {
	it("keys an 'N smaller items' row by its folder too, so two open folders never share a key (review m-9)", () => {
		const a = entriesOf(folder([more(5)]), "/a", undefined);
		const b = entriesOf(folder([more(7)]), "/b", undefined);
		expect(a[0]?.key).not.toBe(b[0]?.key);
		expect(a[0]?.path).toBeNull();
	});
});
