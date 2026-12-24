import { randomUUID } from "node:crypto";
import { AttentionItem, type HeldPart } from "@neo/shared";
import { afterEach, describe, expect, test } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { autoUpdateAttention } from "./attention.js";
import { AutoUpdateStore, type RunFinish } from "./store.js";

const opened: Array<{ $client: { close(): void } }> = [];
afterEach(() => {
	for (const db of opened.splice(0)) db.$client.close();
});

function setup() {
	const db = openDb(":memory:");
	opened.push(db);
	runMigrations(db);
	let now = 1_000;
	const store = new AutoUpdateStore(db, () => now);
	return {
		store,
		item: (name = "web", kind: "stack" | "host" | "vm" = "stack") =>
			store.upsertItem(kind, `ref-${name}`, name),
		run(itemId: string, finish: Partial<RunFinish> = {}) {
			const id = randomUUID();
			store.startRun(itemId, id, null);
			now += 10;
			store.finishRun(id, {
				outcome: "updated",
				summary: "",
				held: [],
				safety: null,
				level: null,
				rebootWaiting: false,
				...finish,
			});
			now += 10;
			return id;
		},
	};
}

const part = (n: number): HeldPart => ({
	what: `package-${n}`,
	reason: "restart",
	detail: `restarts service ${n} and some more words to make it longer than a few characters`,
});

describe("autoUpdateAttention", () => {
	// e.g. the run installed a kernel, the owner rebooted, it did not start and they chose the older one: the run of before
	// still says that a reboot waits, and Home must not
	test("while the kernel holds reboots, an earlier host run asks for none", () => {
		const t = setup();
		const host = t.item("host", "host");
		t.run(host.id, {
			summary:
				"3 updates installed, a reboot is waiting for you (unlock needed)",
			held: [
				{
					what: "Reboot",
					reason: "reboot",
					detail: "A reboot is needed. Reboot when you can unlock it.",
				},
			],
			rebootWaiting: true,
		});
		for (const stateLocked of [false, true]) {
			expect(autoUpdateAttention(t.store, { stateLocked })).toHaveLength(2);
			expect(
				autoUpdateAttention(t.store, { stateLocked, kernelHeld: true }),
			).toEqual([]);
		}
	});

	test("the hold's own part stays on Home, and a VM's reboot is not the host's", () => {
		const t = setup();
		const host = t.item("host", "host");
		t.run(host.id, {
			held: [{ what: "Kernel", reason: "other", detail: "Do not reboot." }],
			level: "warn",
		});
		const vm = t.item("vm", "vm");
		t.run(vm.id, { rebootWaiting: true });
		const items = autoUpdateAttention(t.store, { kernelHeld: true });
		expect(items.map((i) => i.id)).toEqual([
			`autoupdate-run:${host.id}`,
			`autoupdate-reboot:${vm.id}`,
		]);
		expect(items[0]?.detail).toContain("Kernel: Do not reboot.");
	});

	test("a rolled-back run gives one warn run item and one held item", () => {
		const t = setup();
		const item = t.item();
		const runId = t.run(item.id, {
			outcome: "rolled-back",
			summary: "Rolled back: web-1 restarted",
			level: "warn",
			safety: {
				kind: "restic",
				snapshotId: "abcdef1234567890",
				items: [],
				notBackedUp: ["/srv/media"],
			},
		});
		t.store.hold(item.id, "Rolled back: web-1 restarted");
		const items = autoUpdateAttention(t.store);
		expect(items.map((i) => i.id)).toEqual([
			`autoupdate-run:${item.id}`,
			`autoupdate-held:${item.id}`,
		]);
		expect(items[0]).toMatchObject({
			level: "warn",
			title: "Auto-update: web was rolled back",
			href: `/maintenance/auto-update/${item.id}`,
		});
		expect(items[0]?.detail).toContain("Rolled back: web-1 restarted");
		expect(items[0]?.detail).toContain("abcdef12");
		expect(items[0]?.detail).toContain("/srv/media");
		expect(items[1]).toMatchObject({
			level: "warn",
			detail: "Rolled back: web-1 restarted",
		});
		void runId;
	});

	test("a failed rollback gives an error run item", () => {
		const t = setup();
		const item = t.item();
		t.run(item.id, {
			outcome: "failed",
			summary: "The rollback did not work",
			level: "error",
		});
		const [first] = autoUpdateAttention(t.store);
		expect(first).toMatchObject({
			id: `autoupdate-run:${item.id}`,
			level: "error",
			title: "Auto-update: web failed",
		});
	});

	test("an updated run gives none, and neither does nothing", () => {
		const t = setup();
		const item = t.item();
		t.run(item.id, { outcome: "updated", summary: "Updated nginx:1" });
		expect(autoUpdateAttention(t.store)).toEqual([]);
		t.run(item.id, { outcome: "nothing", summary: "No update" });
		expect(autoUpdateAttention(t.store)).toEqual([]);
	});

	test("an updated run with held parts gives a warn item that lists them", () => {
		const t = setup();
		const item = t.item("host", "host");
		t.run(item.id, {
			outcome: "updated",
			summary: "Installed 3 packages",
			held: [part(1), part(2)],
		});
		const items = autoUpdateAttention(t.store);
		expect(items).toHaveLength(1);
		expect(items[0]).toMatchObject({
			level: "warn",
			title: "Auto-update: host updated; some parts are waiting for you",
		});
		expect(items[0]?.detail).toContain("package-1");
		expect(items[0]?.detail).toContain("package-2");
	});

	test("a later updated run clears the item of an earlier failed run", () => {
		const t = setup();
		const item = t.item();
		t.run(item.id, { outcome: "failed", summary: "no", level: "warn" });
		expect(autoUpdateAttention(t.store)).toHaveLength(1);
		t.run(item.id, { outcome: "updated", summary: "ok" });
		expect(autoUpdateAttention(t.store)).toEqual([]);
	});

	test("a run that is still going gives no run item", () => {
		const t = setup();
		const item = t.item();
		t.run(item.id, { outcome: "failed", summary: "no", level: "warn" });
		t.store.startRun(item.id, randomUUID(), null);
		expect(autoUpdateAttention(t.store)).toEqual([]);
	});

	test("markSeen clears the run item but not the held item", () => {
		const t = setup();
		const item = t.item();
		const runId = t.run(item.id, {
			outcome: "rolled-back",
			summary: "x",
			level: "warn",
		});
		t.store.hold(item.id, "Rolled back");
		t.store.markSeen(runId);
		expect(autoUpdateAttention(t.store).map((i) => i.id)).toEqual([
			`autoupdate-held:${item.id}`,
		]);
	});

	test("a held item whose last run was fine still shows", () => {
		const t = setup();
		const item = t.item();
		t.run(item.id, { outcome: "updated", summary: "ok" });
		t.store.hold(item.id, "Held by hand");
		expect(autoUpdateAttention(t.store).map((i) => i.id)).toEqual([
			`autoupdate-held:${item.id}`,
		]);
	});

	test("a reboot that waits gives its own item for a host or a VM", () => {
		const t = setup();
		const host = t.item("host", "host");
		const stack = t.item("web", "stack");
		t.run(host.id, { outcome: "updated", summary: "ok", rebootWaiting: true });
		t.run(stack.id, { outcome: "updated", summary: "ok", rebootWaiting: true });
		const ids = autoUpdateAttention(t.store).map((i) => i.id);
		expect(ids).toEqual([`autoupdate-reboot:${host.id}`]);
	});

	test("with the state lock the host's reboot item says to unlock after it and carries the Reboot action; a VM's and a host without the lock are unchanged", () => {
		const t = setup();
		const host = t.item("host", "host");
		const vm = t.item("dev", "vm");
		t.run(host.id, { outcome: "updated", summary: "ok", rebootWaiting: true });
		t.run(vm.id, { outcome: "updated", summary: "ok", rebootWaiting: true });
		const without = autoUpdateAttention(t.store);
		expect(autoUpdateAttention(t.store, { stateLocked: false })).toEqual(
			without,
		);
		expect(without.some((i) => "action" in i)).toBe(false);
		const locked = autoUpdateAttention(t.store, { stateLocked: true });
		const hostItem = locked.find(
			(i) => i.id === `autoupdate-reboot:${host.id}`,
		);
		expect(hostItem).toMatchObject({
			level: "warn",
			title: "Reboot waiting — you will need to unlock after it",
			action: "reboot",
		});
		expect(AttentionItem.safeParse(hostItem).success).toBe(true);
		// a VM reboots without the host's lock: its item stays as it was
		expect(locked.find((i) => i.id === `autoupdate-reboot:${vm.id}`)).toEqual(
			without.find((i) => i.id === `autoupdate-reboot:${vm.id}`),
		);
	});

	test("the reboot item does not claim the reboot was not allowed (review-4 M-2): it was allowed on some of these runs", () => {
		const t = setup();
		const host = t.item("host", "host");
		t.run(host.id, { outcome: "updated", summary: "ok", rebootWaiting: true });
		const item = autoUpdateAttention(t.store).find(
			(i) => i.id === `autoupdate-reboot:${host.id}`,
		);
		expect(item?.detail).toBe(
			"Updates were installed that take effect after a reboot, and it has not rebooted yet.",
		);
		expect(item?.detail).not.toMatch(/not allowed/);
	});

	test("the detail is cut to 500 characters and says how many parts are not listed", () => {
		const t = setup();
		const item = t.item("host", "host");
		t.run(item.id, {
			outcome: "updated",
			summary: "s".repeat(400),
			held: [part(1), part(2), part(3), part(4), part(5)],
			safety: {
				kind: "host-bundle",
				dir: `/var/lib/neo-apt/auto-update/${"d".repeat(300)}`,
				dbCopy: "/x.db",
			},
		});
		const [first] = autoUpdateAttention(t.store);
		expect(first?.detail.length).toBeLessThanOrEqual(500);
		expect(first?.detail).toContain("and 2 more");
		expect(first?.detail).toContain("package-3");
		expect(first?.detail).not.toContain("package-4");
	});

	test("every item parses as an AttentionItem", () => {
		const t = setup();
		const item = t.item("web app", "stack");
		t.run(item.id, { outcome: "failed", summary: "no", level: "warn" });
		t.store.hold(item.id, "x");
		for (const i of autoUpdateAttention(t.store))
			expect(AttentionItem.safeParse(i).success).toBe(true);
	});
});
