import { describe, expect, it } from "vitest";
import { JOB_KIND_LABEL } from "./job-kinds";

describe("the names of the Google Photos jobs", () => {
	it("do not call a look or a take-apart a stacking, and a close is not an undo", () => {
		// one kind runs the look in Immich (which only reads), the stacking and the taking apart
		expect(JOB_KIND_LABEL["takeout.duplicates"]).toBe("Duplicates in Immich");
		expect(JOB_KIND_LABEL["takeout.close"]).toBe("Close a photo repair");
	});
});
