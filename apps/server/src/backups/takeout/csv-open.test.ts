import { describe, expect, it } from "vitest";
import type { IndexReader } from "./index-reader.js";
import { TakeoutService } from "./service.js";

// A download holds one index and one snapshot of it: when opening fails, nothing is left open.

const service = (index: Partial<IndexReader>) =>
	new TakeoutService({ openIndex: () => index as IndexReader } as never);

describe("opening the report for a download", () => {
	it("closes the index when the snapshot cannot be taken", () => {
		let closed = 0;
		const csv = service({
			snapshot: () => {
				throw new Error("disk I/O error");
			},
			close: () => {
				closed += 1;
			},
		});
		expect(() => csv.openCsv({})).toThrow(/disk I\/O error/);
		expect(closed).toBe(1);
	});

	it("closes the index when the tiles cannot be read", () => {
		let closed = 0;
		const csv = service({
			snapshot: () => undefined,
			reportTiles: () => {
				throw new Error("malformed");
			},
			close: () => {
				closed += 1;
			},
		});
		expect(() => csv.openCsv({})).toThrow(/malformed/);
		expect(closed).toBe(1);
	});

	it("closes the index when there is no report, and gives nothing", () => {
		let closed = 0;
		const csv = service({
			snapshot: () => undefined,
			reportTiles: () => null,
			close: () => {
				closed += 1;
			},
		});
		expect(csv.openCsv({})).toBeNull();
		expect(closed).toBe(1);
	});
});
