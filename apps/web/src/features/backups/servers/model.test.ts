import { describe, expect, it } from "vitest";
import { item } from "../test-fixtures";
import {
	childLabel,
	diskPercent,
	diskWords,
	serverDot,
	serverTotals,
	totalWords,
} from "./model";

const ok = { at: 1, ok: true, error: null };
const bad = { at: 1, ok: false, error: "refused" };

describe("the dot of a server row", () => {
	it("is the worst state of its items", () => {
		expect(serverDot({ lastTest: ok }, [{ state: "protected" }])).toBe(
			"running",
		);
		expect(
			serverDot({ lastTest: ok }, [
				{ state: "protected" },
				{ state: "overdue" },
			]),
		).toBe("warn");
		expect(
			serverDot({ lastTest: ok }, [
				{ state: "overdue" },
				{ state: "failed" },
				{ state: "protected" },
			]),
		).toBe("error");
		expect(serverDot({ lastTest: ok }, [{ state: "off" }])).toBe("neutral");
		expect(
			serverDot({ lastTest: ok }, [{ state: "off" }, { state: "protected" }]),
		).toBe("running");
	});

	it("is an error when the connection failed, whatever the items say, and quiet when there is nothing to say", () => {
		expect(serverDot({ lastTest: bad }, [{ state: "protected" }])).toBe(
			"error",
		);
		expect(serverDot({ lastTest: bad }, [])).toBe("error");
		expect(serverDot({ lastTest: ok }, [])).toBe("neutral");
		expect(serverDot({ lastTest: null }, [])).toBe("neutral");
	});
});

describe("the name of an item under its server", () => {
	it("drops the server's name and the arrow, and keeps any other name whole", () => {
		expect(childLabel("Home › Folders", "Home")).toBe("Folders");
		expect(childLabel("Home › blog", "Home")).toBe("blog");
		expect(childLabel("Folders", "Home")).toBe("Folders");
		expect(childLabel("Home › ", "Home")).toBe("Home › ");
		expect(childLabel("Other › blog", "Home")).toBe("Other › blog");
	});
});

describe("what the items say about the server", () => {
	it("sums the space, names the newest backup and counts the items", () => {
		const totals = serverTotals([
			item({
				repoBytes: 1_000_000_000,
				newest: { at: 100, bytes: 1, addedBytes: 1 },
			}),
			item({
				repoBytes: 2_000_000_000,
				newest: { at: 300, bytes: 1, addedBytes: 1 },
			}),
			item({ repoBytes: 3_000_000_000, newest: null }),
		]);
		expect(totals).toEqual({
			count: 3,
			bytes: 6_000_000_000,
			partial: false,
			lastBackupAt: 300,
		});
		expect(totalWords(totals)).toBe("6 GB");
	});

	it("says so when some items are not measured, and shows a dash when none is, never 0", () => {
		const some = serverTotals([
			item({ repoBytes: 5_000_000_000 }),
			item({ repoBytes: null }),
		]);
		expect(some.partial).toBe(true);
		expect(totalWords(some)).toBe("5 GB or more");
		const none = serverTotals([item({ repoBytes: null })]);
		expect(none.bytes).toBeNull();
		expect(totalWords(none)).toBe("—");
		expect(serverTotals([])).toEqual({
			count: 0,
			bytes: null,
			partial: false,
			lastBackupAt: null,
		});
	});
});

describe("a disk", () => {
	it("says how much is free and how full it is", () => {
		const d = {
			totalBytes: 500_000_000_000,
			usedBytes: 180_000_000_000,
			freeBytes: 320_000_000_000,
		};
		expect(diskWords(d)).toBe("320 GB free of 500 GB");
		expect(diskPercent(d)).toBe(36);
		expect(diskPercent({ totalBytes: 0, usedBytes: 0 })).toBe(0);
		expect(diskPercent({ totalBytes: 10, usedBytes: 99 })).toBe(100);
	});
});
