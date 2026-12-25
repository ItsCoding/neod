// Drafts while the browser's storage is full: nothing typed is lost or doubled between tabs, and the window says so.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const ENTRY = "enaaaaaaaaaa";
const DB = "dbaaaaaaaaaa";
/** How many random runs; more by hand with VITE_DRAFT_RUNS. */
const RUNS = Number(import.meta.env.VITE_DRAFT_RUNS ?? 10);

/** A tab: the modules of its own, so that what only its window holds is its own. */
async function tab() {
	vi.resetModules();
	const unsent = await import("../editor/unsent");
	const drafts = await import("./drafts");
	return { unsent, drafts };
}
type Tab = Awaited<ReturnType<typeof tab>>;

let spy: ReturnType<typeof vi.spyOn> | null = null;
const full = () => {
	spy ??= vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
		throw new DOMException("full", "QuotaExceededError");
	});
};
const room = () => {
	spy?.mockRestore();
	spy = null;
};

beforeEach(() => localStorage.clear());
afterEach(room);

describe("a draft the browser will not store", () => {
	it("counts as text that is only in this window, which asks before it closes", async () => {
		const one = await tab();
		full();
		one.drafts.writeDraft(ENTRY, "only here", DB, "a");
		expect(one.unsent.onlyInWindow()).toBe(true);
		const closing = new Event("beforeunload", { cancelable: true });
		window.dispatchEvent(closing);
		expect(closing.defaultPrevented).toBe(true);
		one.drafts.clearDraft(ENTRY, "a");
		expect(one.unsent.onlyInWindow()).toBe(false);
	});

	it("leaves what another tab has written under the same name since", async () => {
		const one = await tab();
		const two = await tab();
		one.drafts.writeDraft(ENTRY, "ab", DB, "a");
		two.drafts.readDraft(ENTRY, "a");
		two.drafts.writeDraft(ENTRY, "abc", DB, "a");
		full();
		const { box } = one.drafts.writeDraft(ENTRY, "abd", DB, "a");
		expect(box).not.toBe("a");
		expect(one.drafts.readDraft(ENTRY, box)).toBe("abd");
		expect(two.drafts.readDraft(ENTRY, "a")).toBe("abc");
	});

	it.each(Array.from({ length: RUNS }, (_, i) => i + 1))(
		"loses and doubles nothing with two tabs and three boxes (%i)",
		async (seed) => {
			let state = seed * 7919;
			const random = (n: number) => {
				state = (state * 48271) % 2147483647;
				return state % n;
			};
			const tabs: Tab[] = [await tab(), await tab()];
			const boxes = [0, 0, 1].map((of, i) => ({
				of,
				id: `view${i}`,
				box: (tabs[of] as Tab).drafts.openBox(ENTRY, `view${i}`),
				text: "",
			}));
			/** Every box shows what is stored for it, as the storage event makes it. */
			const show = () => {
				for (const one of boxes)
					one.text = (tabs[one.of] as Tab).drafts.readDraft(ENTRY, one.box);
			};
			let next = 0x4e00;
			const typed: string[] = [];
			for (let step = 0; step < 60; step++) {
				const action = random(10);
				if (action < 7) {
					const one = boxes[random(3)] as (typeof boxes)[number];
					const letter = String.fromCharCode(next++);
					typed.push(letter);
					const written = (tabs[one.of] as Tab).drafts.writeDraft(
						ENTRY,
						one.text + letter,
						DB,
						one.box,
					);
					one.box = written.box;
					(tabs[one.of] as Tab).drafts.holdBox(ENTRY, one.id, one.box);
					show();
				} else if (action === 7) {
					spy ? room() : full();
				} else if (action === 8) {
					const of = random(2);
					// with text only in the window the browser asks first
					if ((tabs[of] as Tab).unsent.onlyInWindow()) continue;
					tabs[of] = await tab();
					for (const one of boxes.filter((b) => b.of === of))
						one.box = (tabs[of] as Tab).drafts.openBox(ENTRY, one.id);
					show();
				}
			}
			// The page is there: each tab types what it has.
			let page = "";
			for (const of of random(2) === 0 ? [0, 1] : [1, 0]) {
				const { drafts } = tabs[of] as Tab;
				for (const one of drafts.draftsOf(ENTRY)) {
					page += one.text;
					drafts.clearDraft(ENTRY, one.box, one.raw);
				}
			}
			expect([...page].sort()).toEqual([...typed].sort());
		},
	);
});
