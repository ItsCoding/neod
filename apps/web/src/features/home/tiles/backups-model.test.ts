import type { BackupItemView, BackupsSummary } from "@neo/shared";
import { describe, expect, it } from "vitest";
import { backupLinks, headline } from "./backups-model";

const summary = (over: Partial<BackupsSummary> = {}): BackupsSummary => ({
	counts: {
		protected: 0,
		incomplete: 0,
		overdue: 0,
		failed: 0,
		never: 0,
		off: 0,
		signin: 0,
	},
	running: 0,
	nextRun: null,
	repository: {
		state: "ready",
		share: "nas",
		folder: "neo",
		bytes: null,
		snapshots: null,
		lastCheckAt: null,
		lastCheckOk: null,
	},
	lastFailure: null,
	lastSuccess: null,
	...over,
});
const item = (id: string, state: BackupItemView["state"]) =>
	({ id, state, name: id }) as BackupItemView;

describe("the Backups tile links (spec review I2)", () => {
	it("a state with one item opens that item, with several the filtered list", () => {
		const s = summary({
			counts: {
				protected: 1,
				incomplete: 0,
				overdue: 0,
				failed: 0,
				never: 2,
				off: 0,
				signin: 0,
			},
		});
		const links = backupLinks(s, [
			item("vm-1", "protected"),
			item("stack-a", "never"),
			item("stack-b", "never"),
		]);
		expect(links.state.protected).toBe("/backups/item/vm-1");
		expect(links.state.never).toBe("/backups?filter=never");
		expect(links.state.off).toBe("/backups?filter=off");
	});
	it("a never item that is alone opens its page", () => {
		const s = summary({
			counts: {
				protected: 0,
				incomplete: 0,
				overdue: 0,
				failed: 0,
				never: 1,
				off: 0,
				signin: 0,
			},
		});
		expect(backupLinks(s, [item("neo", "never")]).state.never).toBe(
			"/backups/item/neo",
		);
	});
	it("failed opens the item the summary names, Next opens Settings, Last the item it names", () => {
		const s = summary({
			counts: {
				protected: 0,
				incomplete: 0,
				overdue: 0,
				failed: 1,
				never: 0,
				off: 0,
				signin: 0,
			},
			lastFailure: { itemId: "vm-9", name: "web", at: 1, error: "x" },
			lastSuccess: { itemId: "vm-2", name: "db", at: 2, bytes: 5 },
			nextRun: { at: 3, itemCount: 4 },
		});
		const links = backupLinks(s, []);
		expect(links.state.failed).toBe("/backups/item/vm-9");
		expect(links.lastFailure).toBe("/backups/item/vm-9");
		expect(links.last).toBe("/backups/item/vm-2");
		expect(links.next).toBe("/backups/settings");
	});
	it("several failures open the failed list", () => {
		const s = summary({
			counts: {
				protected: 0,
				incomplete: 0,
				overdue: 0,
				failed: 2,
				never: 0,
				off: 0,
				signin: 0,
			},
			lastFailure: { itemId: "vm-9", name: "web", at: 1, error: null },
		});
		expect(backupLinks(s, []).state.failed).toBe("/backups?filter=failed");
	});
	it("an id with odd characters is encoded", () => {
		const s = summary({
			counts: {
				protected: 0,
				incomplete: 0,
				overdue: 1,
				failed: 0,
				never: 0,
				off: 0,
				signin: 0,
			},
		});
		expect(backupLinks(s, [item("server:a b", "overdue")]).state.overdue).toBe(
			"/backups/item/server%3Aa%20b",
		);
	});
});

describe("the Backups tile headline: the five states, worst first", () => {
	const c = (over: Partial<BackupsSummary["counts"]>) =>
		summary({
			counts: {
				protected: 0,
				incomplete: 0,
				overdue: 0,
				failed: 0,
				never: 0,
				off: 0,
				signin: 0,
				...over,
			},
		});
	it.each([
		[{ failed: 1, overdue: 2, never: 3, protected: 4 }, "failed", 1],
		[{ overdue: 2, never: 3, protected: 4 }, "overdue", 2],
		[{ incomplete: 1, protected: 4, off: 1 }, "incomplete", 1],
		[{ never: 3, protected: 4 }, "never", 3],
		[{ protected: 4, off: 1 }, "protected", 4],
		[{ off: 2 }, "off", 2],
		[{}, "none", 0],
	] as const)("%j is %s", (counts, state, count) => {
		const h = headline(c(counts));
		expect(h.state).toBe(state);
		expect(h.count).toBe(count);
	});
});
