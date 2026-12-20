import { describe, expect, it } from "vitest";
import {
	AutoUpdateDefaults,
	AutoUpdateMountsView,
	AutoUpdateOverrides,
	AutoUpdateSchedule,
	DEFAULT_AUTO_UPDATE,
	MountId,
	resolveSettings,
	SafetyRef,
	VmSudoCheckResult,
	VmSudoInfo,
	VmSudoInput,
} from "./auto-update.js";

const facts = { autoSupported: true };

describe("DEFAULT_AUTO_UPDATE", () => {
	it("parses and holds the spec defaults", () => {
		expect(AutoUpdateDefaults.parse(DEFAULT_AUTO_UPDATE)).toEqual(
			DEFAULT_AUTO_UPDATE,
		);
		expect(DEFAULT_AUTO_UPDATE).toEqual({
			mode: "notify",
			schedule: { everyDays: 7, at: "04:00" },
			windowMinutes: 120,
			allowRestart: false,
			allowReboot: false,
			stackBackup: { enabled: true, mounts: "stack-backup-selection" },
			vmBackup: { enabled: true },
			hostScope: "security",
		});
	});
});

describe("AutoUpdateSchedule", () => {
	it("refuses everyDays out of range", () => {
		expect(
			AutoUpdateSchedule.safeParse({ everyDays: 0, at: "04:00" }).success,
		).toBe(false);
		expect(
			AutoUpdateSchedule.safeParse({ everyDays: 31, at: "04:00" }).success,
		).toBe(false);
	});
	it("refuses a malformed time", () => {
		expect(
			AutoUpdateSchedule.safeParse({ everyDays: 1, at: "24:00" }).success,
		).toBe(false);
		expect(
			AutoUpdateSchedule.safeParse({ everyDays: 1, at: "4:00" }).success,
		).toBe(false);
	});
	it("refuses bad weekdays", () => {
		expect(
			AutoUpdateSchedule.safeParse({ everyDays: 1, at: "04:00", weekdays: [7] })
				.success,
		).toBe(false);
		expect(
			AutoUpdateSchedule.safeParse({ everyDays: 1, at: "04:00", weekdays: [] })
				.success,
		).toBe(false);
	});
	it("refuses unsorted or repeated weekdays", () => {
		expect(
			AutoUpdateSchedule.safeParse({
				everyDays: 1,
				at: "04:00",
				weekdays: [3, 1],
			}).success,
		).toBe(false);
		expect(
			AutoUpdateSchedule.safeParse({
				everyDays: 1,
				at: "04:00",
				weekdays: [1, 1],
			}).success,
		).toBe(false);
	});
	it("accepts the edge values", () => {
		expect(
			AutoUpdateSchedule.safeParse({
				everyDays: 30,
				at: "23:59",
				weekdays: [0, 6],
			}).success,
		).toBe(true);
	});
});

describe("windowMinutes", () => {
	it("refuses 29 and 361", () => {
		for (const windowMinutes of [29, 361]) {
			expect(
				AutoUpdateDefaults.safeParse({ ...DEFAULT_AUTO_UPDATE, windowMinutes })
					.success,
			).toBe(false);
		}
		expect(AutoUpdateOverrides.safeParse({ windowMinutes: 29 }).success).toBe(
			false,
		);
	});
});

describe("resolveSettings", () => {
	it("inherits every field from empty overrides", () => {
		const s = resolveSettings("vm", DEFAULT_AUTO_UPDATE, {}, facts);
		expect(s.mode).toBe("notify");
		expect(s.schedule).toEqual(DEFAULT_AUTO_UPDATE.schedule);
		expect(s.windowMinutes).toBe(120);
		expect(s.allowRestart).toBe(false);
		expect(s.allowReboot).toBe(false);
		expect(Object.values(s.inherited).every(Boolean)).toBe(true);
		expect(s.clamp).toBeNull();
	});

	it("marks only the overridden fields as not inherited", () => {
		const s = resolveSettings(
			"vm",
			DEFAULT_AUTO_UPDATE,
			{ mode: "auto", allowReboot: true },
			facts,
		);
		expect(s.mode).toBe("auto");
		expect(s.allowReboot).toBe(true);
		expect(s.inherited.mode).toBe(false);
		expect(s.inherited.allowReboot).toBe(false);
		expect(s.inherited.schedule).toBe(true);
		expect(s.inherited.windowMinutes).toBe(true);
		expect(s.inherited.allowRestart).toBe(true);
	});

	it("treats null like absent", () => {
		const a = resolveSettings("stack", DEFAULT_AUTO_UPDATE, {}, facts);
		const b = resolveSettings(
			"stack",
			DEFAULT_AUTO_UPDATE,
			{
				mode: null,
				schedule: null,
				windowMinutes: null,
				allowRestart: null,
				allowReboot: null,
				backupEnabled: null,
				backupMounts: null,
				hostScope: null,
			},
			facts,
		);
		expect(b).toEqual(a);
	});

	it("clamps auto to notify for a git stack", () => {
		const s = resolveSettings(
			"stack",
			DEFAULT_AUTO_UPDATE,
			{ mode: "auto" },
			{ git: true, autoSupported: true },
		);
		expect(s.mode).toBe("notify");
		expect(s.clamp).toBe(
			"A git stack is updated by its branch; auto-update only notifies",
		);
	});

	it("clamps auto to notify for a container", () => {
		const s = resolveSettings(
			"container",
			DEFAULT_AUTO_UPDATE,
			{ mode: "auto" },
			facts,
		);
		expect(s.mode).toBe("notify");
		expect(s.clamp).toBe("Not in a neod stack: notify only");
	});

	it("clamps auto to notify when no pipeline exists yet", () => {
		const s = resolveSettings(
			"vm",
			DEFAULT_AUTO_UPDATE,
			{ mode: "auto" },
			{ autoSupported: false },
		);
		expect(s.mode).toBe("notify");
		expect(s.clamp).toBe("Not available yet");
	});

	it("does not clamp off", () => {
		const s = resolveSettings(
			"container",
			DEFAULT_AUTO_UPDATE,
			{ mode: "off" },
			facts,
		);
		expect(s.mode).toBe("off");
		expect(s.clamp).toBeNull();
	});

	it("always backs up the host", () => {
		const s = resolveSettings(
			"host",
			DEFAULT_AUTO_UPDATE,
			{ backupEnabled: false },
			facts,
		);
		expect(s.backup).toEqual({ enabled: true, mounts: null });
	});

	it("takes the stack backup from stackBackup merged with the overrides", () => {
		const own = resolveSettings("stack", DEFAULT_AUTO_UPDATE, {}, facts);
		expect(own.backup).toEqual({
			enabled: true,
			mounts: "stack-backup-selection",
		});
		const s = resolveSettings(
			"stack",
			DEFAULT_AUTO_UPDATE,
			{ backupEnabled: false, backupMounts: ["project", "volume:data"] },
			facts,
		);
		expect(s.backup).toEqual({
			enabled: false,
			mounts: ["project", "volume:data"],
		});
		expect(s.inherited.backupEnabled).toBe(false);
		expect(s.inherited.backupMounts).toBe(false);
	});

	it("takes the VM backup from vmBackup and has no mounts", () => {
		const s = resolveSettings(
			"vm",
			{ ...DEFAULT_AUTO_UPDATE, vmBackup: { enabled: false } },
			{},
			facts,
		);
		expect(s.backup).toEqual({ enabled: false, mounts: null });
	});

	it("has no backup for a container or an image project", () => {
		for (const kind of ["container", "image-project"] as const) {
			expect(
				resolveSettings(
					kind,
					DEFAULT_AUTO_UPDATE,
					{ backupEnabled: true },
					facts,
				).backup.enabled,
			).toBe(false);
		}
	});

	it("has a host scope only for the host", () => {
		expect(
			resolveSettings("stack", DEFAULT_AUTO_UPDATE, {}, facts).hostScope,
		).toBeNull();
		expect(
			resolveSettings("host", DEFAULT_AUTO_UPDATE, {}, facts).hostScope,
		).toBe("security");
		expect(
			resolveSettings("host", DEFAULT_AUTO_UPDATE, { hostScope: "all" }, facts)
				.hostScope,
		).toBe("all");
	});
});

describe("MountId", () => {
	it("accepts project and a volume", () => {
		expect(MountId.safeParse("project").success).toBe(true);
		expect(MountId.safeParse("volume:jellyfin_config").success).toBe(true);
	});
	it("refuses a bad volume name and a bind mount", () => {
		expect(MountId.safeParse("volume:").success).toBe(false);
		expect(MountId.safeParse("volume:-bad").success).toBe(false);
		expect(MountId.safeParse("volume:a/b").success).toBe(false);
		expect(MountId.safeParse("bind:/etc").success).toBe(false);
	});
});

describe("the views of the drawer", () => {
	it("the mounts view takes a bind mount as an unselectable row and refuses extra fields", () => {
		const view = {
			backup: { ok: false, reason: "No backup target is set up" },
			mounts: [
				{
					id: "bind:/srv/media",
					label: "/srv/media",
					backupable: false,
					inSelection: false,
				},
			],
		};
		expect(AutoUpdateMountsView.parse(view)).toEqual(view);
		expect(AutoUpdateMountsView.safeParse({ ...view, extra: 1 }).success).toBe(
			false,
		);
		expect(
			AutoUpdateMountsView.safeParse({ ...view, backup: { ok: false } })
				.success,
		).toBe(false);
	});

	it("the VM sudo views carry the snippet, the stored check and the refused command lines", () => {
		const info = {
			user: "spike",
			snippet: "spike ALL=(root) NOPASSWD: /usr/bin/apt-get update\n",
			check: { at: 1_800_000_000_000, ok: true, detail: "ok" },
		};
		expect(VmSudoInfo.parse(info)).toEqual(info);
		expect(VmSudoInfo.parse({ ...info, check: null }).check).toBeNull();
		const result = { ok: false, detail: "sudo refused", missing: ["apt-get"] };
		expect(VmSudoCheckResult.parse(result)).toEqual(result);
		expect(VmSudoInput.safeParse({ itemId: "not-a-uuid" }).success).toBe(false);
	});
});

describe("SafetyRef", () => {
	it("round-trips each kind", () => {
		const refs = [
			{
				kind: "restic",
				snapshotId: "abcdef12",
				items: [{ kind: "volume", name: "data" }, { kind: "projectDir" }],
				notBackedUp: ["/srv/media"],
			},
			{ kind: "vm-snapshot", name: "neo-au-1", firmware: true },
			// the update was checked and the overlay is still to be merged
			{
				kind: "vm-snapshot",
				name: "neo-au-1",
				firmware: false,
				merge: "updated",
			},
			{ kind: "vm-backup", backupId: "b1" },
			{
				kind: "host-bundle",
				dir: "/var/lib/neo-apt/auto-update/r1",
				dbCopy: "/x/r1.db",
			},
		];
		for (const ref of refs) {
			expect(SafetyRef.parse(ref)).toEqual(ref);
		}
	});
});
