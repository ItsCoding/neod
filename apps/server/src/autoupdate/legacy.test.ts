import { DEFAULT_AUTO_UPDATE, type Stack } from "@neo/shared";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, test } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { setting, stackImagePolicy } from "../db/schema.js";
import { migrateLegacy } from "./legacy.js";
import { AutoUpdateStore } from "./store.js";

const opened: Array<{ $client: { close(): void } }> = [];
afterEach(() => {
	for (const db of opened.splice(0)) db.$client.close();
});

const stack = (id: string, name: string, git = false): Stack =>
	({ id, name, source: git ? "git" : "inline" }) as Stack;

function setup(
	over: {
		/** null: the stack source is not there (Docker is off at this start). */
		stacks?: Stack[] | null;
		security?: boolean;
		turnOff?: () => Promise<void>;
		hostAuto?: boolean;
	} = {},
) {
	const db = openDb(":memory:");
	opened.push(db);
	runMigrations(db);
	const store = new AutoUpdateStore(db, () => 5_000);
	const audits: string[] = [];
	const off = { calls: 0 };
	const source = { stacks: over.stacks };
	const deps = {
		db,
		store,
		clock: () => 5_000,
		stacks: async () => (source.stacks === null ? null : (source.stacks ?? [])),
		securityEnabled: async () => over.security ?? false,
		hostAutoSupported: () => over.hostAuto ?? true,
		turnSecurityOff:
			over.turnOff ??
			(async () => {
				off.calls += 1;
			}),
		audit: (action: string, target: string) =>
			audits.push(`${action} ${target}`),
	};
	return {
		db,
		store,
		audits,
		off,
		source,
		run: () => migrateLegacy(deps),
		deps,
		policy(mode: "off" | "notify" | "auto", start = "03:00", minutes = 120) {
			db.insert(setting)
				.values({
					key: "imageUpdatePolicy",
					value: { mode, window: { start, minutes } },
					updatedAt: 1,
				})
				.run();
		},
		override(stackId: string, mode: "off" | "notify" | "auto") {
			db.insert(stackImagePolicy).values({ stackId, mode, updatedAt: 1 }).run();
		},
		itemOf(kind: "stack" | "host", ref: string) {
			return store.items().find((i) => i.kind === kind && i.ref === ref);
		},
		marker: () =>
			db
				.select()
				.from(setting)
				.where(eq(setting.key, "autoUpdate.legacyMigrated"))
				.get(),
	};
}

/** The notes the migration stored in its marker. */
function notesOf(t: { marker(): { value: unknown } | undefined }): string[] {
	const marker = t.marker();
	return marker ? (marker.value as { notes: string[] }).notes : [];
}

describe("migrateLegacy", () => {
	test("no old settings: marked done, nothing changed", async () => {
		const t = setup({ stacks: [stack("s1", "web")] });
		const out = await t.run();
		expect(out.migrated).toBe(true);
		expect(t.store.items()).toEqual([]);
		expect(t.store.defaults()).toEqual(DEFAULT_AUTO_UPDATE);
		expect(t.marker()).toBeDefined();
		expect(t.off.calls).toBe(0);
	});

	test("default notify with one stack overridden to auto: that stack is auto, the defaults are unchanged", async () => {
		const t = setup({ stacks: [stack("s1", "web"), stack("s2", "db")] });
		t.policy("notify", "03:00", 120);
		t.override("s1", "auto");
		await t.run();
		expect(t.itemOf("stack", "s1")?.overrides).toEqual({ mode: "auto" });
		expect(t.itemOf("stack", "s2")).toBeUndefined();
		expect(t.store.defaults().mode).toBe("notify");
		expect(t.audits).toContain("autoupdate.legacy stack-mode auto web");
	});

	test("default auto: plain stacks get auto, a git stack gets nothing, an override of off stays off", async () => {
		const t = setup({
			stacks: [
				stack("s1", "a"),
				stack("s2", "b"),
				stack("g1", "gitty", true),
				stack("s3", "c"),
				stack("g2", "gitoff", true),
			],
		});
		t.policy("auto");
		t.override("s3", "off");
		t.override("g2", "off");
		await t.run();
		expect(t.itemOf("stack", "s1")?.overrides).toEqual({ mode: "auto" });
		expect(t.itemOf("stack", "s2")?.overrides).toEqual({ mode: "auto" });
		expect(t.itemOf("stack", "g1")).toBeUndefined();
		expect(t.itemOf("stack", "s3")?.overrides).toEqual({ mode: "off" });
		expect(t.itemOf("stack", "g2")?.overrides).toEqual({ mode: "off" });
		// the old default never becomes the new global default: VMs and the host would turn auto with it
		expect(t.store.defaults().mode).toBe("notify");
	});

	test("the old window becomes the daily default schedule, the window is cut to 360", async () => {
		const t = setup();
		t.policy("notify", "03:00", 400);
		await t.run();
		expect(t.store.defaults().schedule).toEqual({ everyDays: 1, at: "03:00" });
		expect(t.store.defaults().windowMinutes).toBe(360);
	});

	test("a window shorter than 30 minutes cannot exist, a long one of 90 stays", async () => {
		const t = setup();
		t.policy("notify", "02:15", 90);
		await t.run();
		expect(t.store.defaults()).toMatchObject({
			schedule: { everyDays: 1, at: "02:15" },
			windowMinutes: 90,
		});
	});

	test("the security switch on: the host item is auto with scope security, and the switch is turned off once", async () => {
		const t = setup({ security: true });
		await t.run();
		expect(t.itemOf("host", "host")?.overrides).toMatchObject({
			mode: "auto",
			hostScope: "security",
		});
		expect(t.off.calls).toBe(1);
		expect(t.audits).toContain("autoupdate.legacy security-switch host");
	});

	test("I-A4: the old switch ran daily, so the host item keeps a daily schedule (the default is every 7 days)", async () => {
		const t = setup({ security: true });
		await t.run();
		expect(t.itemOf("host", "host")?.overrides).toEqual({
			mode: "auto",
			hostScope: "security",
			schedule: { everyDays: 1, at: "04:00" },
		});
		expect(notesOf(t).join(" ")).toMatch(/daily/);
		// the defaults stay as they were: VMs and stacks keep the weekly default
		expect(t.store.defaults().schedule).toEqual(DEFAULT_AUTO_UPDATE.schedule);
	});

	test("I-A4: with the old image window the host is daily at that time", async () => {
		const t = setup({ security: true });
		t.policy("notify", "03:30", 120);
		await t.run();
		expect(t.itemOf("host", "host")?.overrides.schedule).toEqual({
			everyDays: 1,
			at: "03:30",
		});
	});

	test("M-A3: a stack that became auto gets a note that it waits when Docker backups are not set up", async () => {
		const t = setup({ stacks: [stack("s1", "web")] });
		t.policy("auto");
		await t.run();
		expect(notesOf(t).join(" ")).toMatch(/web: auto.*backups/i);
	});

	test("M-A5: without the stack source the security switch is still moved, but the migration stays open for the policy part", async () => {
		const t = setup({ stacks: null, security: true });
		t.policy("auto");
		const out = await t.run();
		expect(out.migrated).toBe(false);
		expect(t.itemOf("host", "host")?.overrides).toMatchObject({ mode: "auto" });
		expect(t.off.calls).toBe(1);
		expect(t.marker()).toBeUndefined();
	});

	test("M-A5: when the stacks cannot be listed (Docker is off at this start) nothing is marked, and the old modes are moved at a start that can list them", async () => {
		const t = setup({ stacks: null });
		t.policy("auto");
		const first = await t.run();
		expect(first.migrated).toBe(false);
		expect(t.marker()).toBeUndefined();
		expect(t.store.items()).toEqual([]);
		t.source.stacks = [stack("s1", "web")];
		const second = await t.run();
		expect(second.migrated).toBe(true);
		expect(t.itemOf("stack", "s1")?.overrides).toEqual({ mode: "auto" });
	});

	test("turnSecurityOff throws: not marked, and a second call tries again", async () => {
		let fail = true;
		let calls = 0;
		const t = setup({
			security: true,
			turnOff: async () => {
				calls += 1;
				if (fail) throw new Error("the helper is not available");
			},
		});
		await expect(t.run()).rejects.toThrow("the helper is not available");
		expect(t.marker()).toBeUndefined();
		fail = false;
		const out = await t.run();
		expect(out.migrated).toBe(true);
		expect(calls).toBe(2);
		expect(t.marker()).toBeDefined();
	});

	test("without a host pipeline the switch stays on and the stacks are not moved twice", async () => {
		const t = setup({
			security: true,
			hostAuto: false,
			stacks: [stack("s1", "web")],
		});
		t.policy("auto");
		const first = await t.run();
		expect(first.migrated).toBe(false);
		expect(t.off.calls).toBe(0);
		expect(t.itemOf("host", "host")).toBeUndefined();
		expect(t.marker()).toBeUndefined();
		// the owner changes the stack's mode, then neo starts again: the change stays
		const item = t.itemOf("stack", "s1");
		t.store.setOverrides(item?.id as string, { mode: "off" });
		await t.run();
		expect(t.itemOf("stack", "s1")?.overrides).toEqual({ mode: "off" });
	});

	test("what the owner chooses while the stacks are still being listed stays", async () => {
		const t = setup();
		t.policy("auto", "02:00");
		let list = (_stacks: Stack[]) => {};
		t.deps.stacks = () =>
			new Promise<Stack[]>((resolve) => {
				list = resolve;
			});
		t.deps.securityEnabled = async () => true;
		const running = t.run();
		// the panel answers meanwhile: one stack off, another with a schedule of its own, the host weekly, the defaults
		const off = t.store.upsertItem("stack", "s1", "web");
		t.store.setOverrides(off.id, { mode: "off" });
		const timed = t.store.upsertItem("stack", "s2", "db");
		t.store.setOverrides(timed.id, {
			schedule: { everyDays: 3, at: "01:00" },
		});
		const host = t.store.upsertItem("host", "host", "Host");
		t.store.setOverrides(host.id, {
			schedule: { everyDays: 7, at: "05:00" },
		});
		const defaults = {
			...DEFAULT_AUTO_UPDATE,
			schedule: { everyDays: 14, at: "22:00" },
		};
		t.store.setDefaults(defaults);
		list([stack("s1", "web"), stack("s2", "db"), stack("s3", "new")]);
		await running;

		expect(t.itemOf("stack", "s1")?.overrides).toEqual({ mode: "off" });
		expect(t.itemOf("stack", "s2")?.overrides).toEqual({
			mode: "auto",
			schedule: { everyDays: 3, at: "01:00" },
		});
		expect(t.itemOf("stack", "s3")?.overrides).toEqual({ mode: "auto" });
		expect(t.itemOf("host", "host")?.overrides).toEqual({
			mode: "auto",
			hostScope: "security",
			schedule: { everyDays: 7, at: "05:00" },
		});
		expect(t.store.defaults()).toEqual(defaults);
		expect(t.audits).not.toContain("autoupdate.legacy stack-mode auto web");
		expect(t.audits).not.toContain("autoupdate.legacy window defaults");
	});

	test("a second run after success does nothing", async () => {
		const t = setup({ security: true, stacks: [stack("s1", "web")] });
		t.policy("auto");
		await t.run();
		const audits = t.audits.length;
		const again = await t.run();
		expect(again.migrated).toBe(false);
		expect(t.off.calls).toBe(1);
		expect(t.audits).toHaveLength(audits);
	});
});
