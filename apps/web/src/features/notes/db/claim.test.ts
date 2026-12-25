import { beforeEach, describe, expect, it } from "vitest";
import { claimDraft } from "./drafts";

beforeEach(() => localStorage.clear());

describe("the claim of a draft without Web Locks", () => {
	it("runs what it was given once, also when that throws", async () => {
		let runs = 0;
		await claimDraft("entry1", () => {
			runs++;
			throw new Error("the editor is gone");
		}).catch(() => {});
		expect(runs).toBe(1);
		expect(localStorage.length).toBe(0);
	});

	it("is not held up by a claim dated in the future (a clock set back)", async () => {
		localStorage.setItem(
			"neo.notes.draft-claim.entry1",
			JSON.stringify({ tab: "gone", at: Date.now() + 3_600_000 }),
		);
		let runs = 0;
		await claimDraft("entry1", () => runs++);
		expect(runs).toBe(1);
	}, 2000);
});
