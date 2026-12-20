import type { BackupItemView, BackupRunView } from "@neo/shared";
import { afterEach, describe, expect, test } from "vitest";
import type { NotifyEvent } from "../../notify/service.js";
import { attachItemsNotify, type NotifyItemsPort } from "./notify.js";

const view = (over: Partial<BackupItemView>): BackupItemView =>
	({
		id: "stack-1",
		kind: "stack",
		name: "Photos",
		group: "stacks",
		state: "protected",
		running: false,
		enabled: true,
		...over,
	}) as BackupItemView;

function rig(items: BackupItemView[]) {
	const listeners = new Set<(e: never) => void>();
	const repo = {
		state: "ready" as "ready" | "unreachable" | "missing" | "no-share",
		lastCheckOk: null as boolean | null,
	};
	const port = {
		list: () => items,
		runs: () =>
			[{ result: "failed", error: "restic exited 1" }] as BackupRunView[],
		onEvent(l: never) {
			listeners.add(l);
			return () => void listeners.delete(l);
		},
		deps: { restic: { facts: async () => ({ ...repo }) } },
	} as unknown as NotifyItemsPort;
	const reconciled: NotifyEvent[][] = [];
	const watcher = attachItemsNotify({
		items: port,
		notify: { reconcile: async (e) => void reconciled.push(e) },
		startMs: 1e9,
		tickMs: 1e9,
		settleMs: 1,
	});
	return {
		items,
		repo,
		reconciled,
		watcher,
		emit: () => {
			for (const l of listeners)
				l({ type: "state-changed", state: "failed", run: null } as never);
		},
	};
}

let current: ReturnType<typeof rig> | undefined;
const use = (r: ReturnType<typeof rig>) => {
	current = r;
	return r;
};
afterEach(() => current?.watcher.detach());

const keys = (r: ReturnType<typeof rig>) =>
	(r.reconciled.at(-1) ?? []).map((e) => e.key).sort();

describe("attachItemsNotify", () => {
	test("failed, overdue and never become events with a link to the item and the run's error", async () => {
		const r = use(
			rig([
				view({ id: "a", name: "Photos", state: "failed" }),
				view({ id: "b", name: "Music", state: "overdue" }),
				view({ id: "c", name: "Docs", state: "never" }),
				view({ id: "d", name: "Fine", state: "protected" }),
			]),
		);
		await r.watcher.look(true);
		expect(keys(r)).toEqual([
			"backup.failed:a",
			"backup.never:c",
			"backup.overdue:b",
		]);
		const failed = r.reconciled[0]?.find((e) => e.kind === "backup.failed");
		expect(failed?.title).toBe("The backup of Photos failed");
		expect(failed?.body).toContain("restic exited 1");
		expect(failed?.href).toBe("/backups/item/a");
	});

	test("neod itself is named as such", async () => {
		const r = use(
			rig([view({ id: "neo", kind: "neo", name: "neo", state: "failed" })]),
		);
		await r.watcher.look(true);
		expect(r.reconciled[0]?.[0]?.title).toBe(
			"The backup of neod itself failed",
		);
	});

	test("never is only said once the repository exists, and not for items that are switched off", async () => {
		const r = use(
			rig([
				view({ id: "c", state: "never" }),
				view({ id: "e", state: "never", enabled: false }),
			]),
		);
		r.repo.state = "no-share";
		await r.watcher.look(true);
		expect(keys(r)).toEqual([]);
		r.repo.state = "ready";
		await r.watcher.look(true);
		expect(keys(r)).toEqual(["backup.never:c"]);
	});

	test("an unreachable repository is one event instead of one per failed item", async () => {
		const r = use(
			rig([
				view({ id: "a", state: "failed" }),
				view({ id: "b", state: "overdue" }),
			]),
		);
		r.repo.state = "unreachable";
		await r.watcher.look(true);
		expect(keys(r)).toEqual(["backup.repository-unreachable:repository"]);
		// back again: the items are reported on their own
		r.repo.state = "ready";
		await r.watcher.look(true);
		expect(keys(r)).toEqual(["backup.failed:a", "backup.overdue:b"]);
	});

	test("an unreachable repository with nothing due says nothing", async () => {
		const r = use(rig([view({ id: "a", state: "protected" })]));
		r.repo.state = "unreachable";
		await r.watcher.look(true);
		expect(keys(r)).toEqual([]);
	});

	test("a failed weekly check is an event while it lasts", async () => {
		const r = use(rig([view({})]));
		r.repo.lastCheckOk = false;
		await r.watcher.look(true);
		expect(keys(r)).toEqual(["backup.check-failed:repository"]);
		r.repo.lastCheckOk = true;
		await r.watcher.look(true);
		expect(keys(r)).toEqual([]);
	});

	test("an event of the items layer makes it look soon; without a refresh the repository is not asked again", async () => {
		const r = use(rig([view({ id: "a", state: "failed" })]));
		await r.watcher.look(true);
		r.repo.state = "unreachable"; // not read again by a plain look
		await r.watcher.look(false);
		expect(keys(r)).toEqual(["backup.failed:a"]);
		r.emit();
		await new Promise((resolve) => setTimeout(resolve, 30));
		expect(keys(r)).toEqual(["backup.repository-unreachable:repository"]);
	});
});

describe("an incomplete backup is no notification (RB3 I3)", () => {
	test("nothing is late and nothing failed: no event, so no reminder every 24 hours; the Home item and the Backups page say it", async () => {
		const r = use(
			rig([view({ id: "a", name: "Photos", state: "incomplete" })]),
		);
		await r.watcher.look(true);
		expect(keys(r)).toEqual([]);
	});
});
