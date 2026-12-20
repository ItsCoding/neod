import { type BackupItemView, ICLOUD_ITEM_ID } from "@neo/shared";
import { describe, expect, it, vi } from "vitest";
import { BackupScheduler, type SubjectKind } from "../scheduler.js";
import { itemsAttention } from "./attention.js";
import { attachItemsNotify } from "./notify.js";
import { deriveState } from "./state.js";

// What the items layer does differently for a cloud account (the iCloud archive).

const state = {
	now: Date.UTC(2026, 11, 17, 12),
	zone: "UTC",
	enabled: true,
	plan: { at: "02:30", days: [] },
	planSavedAt: null,
	everSucceeded: true,
	runs: [{ startedAt: Date.UTC(2026, 11, 17, 3), result: "failed" as const }],
};

const view = (over: Partial<BackupItemView>): BackupItemView =>
	({
		id: ICLOUD_ITEM_ID,
		kind: "icloud",
		name: "iCloud",
		group: "cloud",
		state: "signin",
		enabled: true,
		...over,
	}) as BackupItemView;

describe("a cloud account that needs a sign-in", () => {
	it("says so rather than failed or overdue, unless it is switched off", () => {
		expect(deriveState({ ...state, signIn: true }).state).toBe("signin");
		expect(deriveState(state).state).toBe("failed");
		expect(deriveState({ ...state, signIn: true, enabled: false }).state).toBe(
			"off",
		);
	});

	it("is an error on Home, with what Apple said", () => {
		const [item] = itemsAttention({
			items: [view({})],
			errorOf: () => "Apple asks for a new verification code.",
			repositoryConfigured: false,
		});
		expect(item).toMatchObject({
			level: "error",
			title: "iCloud needs you to sign in",
		});
		expect(item?.detail).toContain("verification code");
	});

	it("lists what could not be saved", () => {
		const [item] = itemsAttention({
			items: [view({ state: "incomplete", missing: ["Drive/a.bin"] })],
			errorOf: () => null,
			repositoryConfigured: true,
		});
		expect(item?.title).toBe("Some items of iCloud could not be saved");
		expect(item?.detail).toContain("Drive/a.bin");
	});

	it("is notified even while the backup repository cannot be reached", async () => {
		const reconcile = vi.fn(async (_events: { title: string }[]) => {});
		const notify = attachItemsNotify({
			items: {
				list: () => [
					view({}),
					view({ id: "neo", kind: "neo", state: "failed" }),
				],
				runs: () => [],
				onEvent: () => () => {},
				deps: {
					restic: {
						facts: async () => ({
							state: "unreachable" as const,
							lastCheckOk: null,
						}),
					},
				},
			},
			notify: { reconcile },
		});
		await notify.look(true);
		notify.detach();
		expect(reconcile.mock.calls[0]?.[0].map((e) => e.title)).toEqual([
			"The backup repository cannot be reached",
			"iCloud needs you to sign in",
		]);
	});
});

describe("the scheduler and a detached kind", () => {
	it("starts it without holding up the next backup", async () => {
		const started: string[] = [];
		const scheduler = new BackupScheduler({
			clock: () => 0,
			jobs: { get: () => ({ state: "running" }) as never },
		});
		const kind = (itemId: string, detached: boolean): SubjectKind => ({
			detached,
			due: async () => [{ kind: "icloud", itemId }],
			start: async () => {
				started.push(itemId);
				return itemId;
			},
		});
		scheduler.registerSubjectKind("icloud", kind("cloud", true));
		scheduler.registerSubjectKind("neo", kind("neo", false));
		await scheduler.tick();
		expect(started).toEqual(["neo", "cloud"]);
		expect(scheduler.busy()).toBe(true);
	});
});
