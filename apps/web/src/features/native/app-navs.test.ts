import { describe, expect, it } from "vitest";
import { ICON_NAMES } from "@/components/icons";
import { ACTIVITY_TABS } from "@/features/activity/tabs";
import type { BuiltinAppId } from "@/page-def";
import { APP_NAVS } from "./app-navs";

const IDS: BuiltinAppId[] = [
	"home",
	"machines",
	"docker",
	"terminal",
	"files",
	"notes",
	"activity",
	"maintenance",
	"assistant",
	"settings",
	"backups",
	"disk",
	"drop",
	"network",
	"store",
	"memory",
];

describe("APP_NAVS", () => {
	it("gives every root of every registered app an icon of the registry, and no icon to two roots of one app", () => {
		const names = new Set<string>(ICON_NAMES);
		for (const id of IDS) {
			const icons = APP_NAVS[id].roots.map((r) => r.icon);
			for (const [at, icon] of icons.entries()) {
				expect(icon, `${id} root ${APP_NAVS[id].roots[at]?.id}`).toBeTruthy();
				expect(names.has(icon), `${id}: ${icon}`).toBe(true);
			}
			expect(new Set(icons).size, `${id} repeats an icon`).toBe(icons.length);
		}
	});

	it("has one record per built-in app, each naming its app", () => {
		expect(Object.keys(APP_NAVS).sort()).toEqual([...IDS].sort());
		for (const id of IDS) expect(APP_NAVS[id].app).toBe(id);
	});

	it("only Overview, Machines, Docker, Settings, Backups, Disk, Terminal, Files, Activity, Notes, Maintenance, Assistant, Drop, Network and Memory are native until the milestone of another app moves it", () => {
		const native: readonly BuiltinAppId[] = [
			"home",
			"machines",
			"docker",
			"settings",
			"backups",
			"terminal",
			"files",
			"activity",
			"notes",
			"maintenance",
			"assistant",
			"disk",
			"drop",
			"network",
			"store",
			"memory",
		];
		for (const id of IDS)
			expect(APP_NAVS[id].native, id).toBe(native.includes(id));
	});

	it("roots of the apps with sections", () => {
		const roots = (id: BuiltinAppId) =>
			APP_NAVS[id].roots.map((r) => [r.label, r.href]);
		expect(roots("home")).toEqual([]);
		expect(roots("machines")).toEqual([
			["Machines", "/machines"],
			["Disk image library", "/machines/library"],
		]);
		expect(roots("docker")).toEqual([
			["Stacks", "/docker"],
			["Containers", "/docker/containers"],
			["Images", "/docker/images"],
			["Volumes", "/docker/volumes"],
			["Networks", "/docker/networks"],
		]);
		// The Terminal has no root sections: its sidebar lists the overview, New session and the sessions themselves, and the
		// phone's root is the grouped sessions (no pill strip with a single pill).
		expect(roots("terminal")).toEqual([]);
		expect(roots("disk")).toEqual([
			["Overview", "/disk"],
			["Space", "/disk/space"],
			["NAS shares", "/disk/nas"],
			["Where things are", "/disk/where"],
			["Drives", "/disk/drives"],
			["Machine reserve", "/disk/reserve"],
		]);
		expect(roots("network")).toEqual([
			["Overview", "/network"],
			["Devices", "/network/devices"],
			["Traffic", "/network/traffic"],
			["Connectivity", "/network/connectivity"],
			["Speed", "/network/speed"],
			["Automation", "/network/automation"],
		]);
		expect(roots("maintenance")).toEqual([
			["Overview", "/maintenance"],
			["Vulnerabilities", "/maintenance/vulnerabilities"],
			["Changelogs", "/maintenance/changelogs"],
			["Auto-update", "/maintenance/auto-update"],
		]);
	});

	it("Activity's roots are its tabs, in order, with their feature gates; Network, Connectivity and Speed are not among them", () => {
		expect(ACTIVITY_TABS.map((t) => t.id)).toEqual([
			"overview",
			"processes",
			"use",
			"hardware",
			"containers",
			"vms",
			"system",
		]);
		expect(
			APP_NAVS.activity.roots.map((r) => [r.id, r.label, r.feature]),
		).toEqual(ACTIVITY_TABS.map((t) => [t.id, t.label, t.feature]));
		expect(APP_NAVS.activity.roots.map((r) => r.href)).toEqual(
			ACTIVITY_TABS.map((t) =>
				t.id === "overview" ? "/activity" : `/activity/${t.id}`,
			),
		);
	});

	it("the apps whose root is a list say so, and have no roots", () => {
		for (const id of ["files", "notes", "assistant", "settings"] as const) {
			expect(APP_NAVS[id].roots, id).toEqual([]);
			expect(APP_NAVS[id].listRoot, id).toBe(true);
		}
		expect(APP_NAVS.backups.roots.map((r) => r.id)).toEqual([
			"overview",
			"timeline",
			"storage",
			"settings",
		]);
		expect(APP_NAVS.backups.listRoot).toBeUndefined();
	});
});
