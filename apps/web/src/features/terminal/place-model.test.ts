import type { TerminalTarget } from "@neo/shared";
import { describe, expect, it } from "vitest";
import { STOPPED_REASON } from "./new-session";
import { placeSections, placeTabs, toPlaces } from "./place-model";

const TARGETS: TerminalTarget[] = [
	{ id: "host", label: "neo-host", kind: "host" },
	{ id: "web-01", label: "web-01", kind: "vm", state: "available" },
	{ id: "build-02", label: "build-02", kind: "vm", state: "stopped" },
	{ id: "c1", label: "jellyfin", kind: "container", stack: "media" },
	{ id: "c2", label: "nextcloud", kind: "container", stack: "cloud" },
	{ id: "c3", label: "lone", kind: "container", warning: "Reaches the host" },
	{ id: "old-nas", label: "old-nas", kind: "box", away: "old-nas" },
	{ id: "srv-00000001", label: "Backup server", kind: "server" },
];

const places = (over: Record<string, string> = {}) =>
	toPlaces(TARGETS, {
		reasonOf: (target) =>
			over[target.id] ??
			(target.state === "stopped" ? STOPPED_REASON : undefined),
		addressOf: (id) =>
			id === "srv-00000001" ? "user@192.168.1.50" : undefined,
	});

const titles = (sections: ReturnType<typeof placeSections>) =>
	sections.map((s) => [s.title, s.places.map((p) => p.label)]);

describe("places to choose from", () => {
	it("says what each one is, or a saved server's address", () => {
		expect(places().map((p) => p.sub)).toEqual([
			"This server",
			"Machine",
			"Machine",
			"Stack media",
			"Stack cloud",
			"Container",
			"Other computer",
			"user@192.168.1.50",
		]);
	});

	it("keeps a warning and why a place may not answer beside one that can be chosen", () => {
		const all = places();
		expect(all.find((p) => p.id === "c3")?.notes).toEqual(["Reaches the host"]);
		expect(all.find((p) => p.id === "old-nas")?.notes).toEqual([
			"old-nas is away. Sessions in it are kept.",
		]);
	});

	it("gives the way to put right a stopped machine and a server that neod cannot sign in to", () => {
		const all = places({
			"srv-00000001": "Not signed in",
		});
		expect(all.find((p) => p.id === "build-02")).toMatchObject({
			reason: STOPPED_REASON,
			way: { href: "/machines/build-02", label: "Open the machine" },
		});
		expect(all.find((p) => p.id === "srv-00000001")?.way).toEqual({
			href: "/terminal/servers",
			label: "Open Servers",
		});
		expect(all.find((p) => p.id === "web-01")?.way).toBeUndefined();
	});

	it("counts the kinds and leaves out a kind without places", () => {
		expect(placeTabs(places()).map((t) => `${t.label} ${t.count}`)).toEqual([
			"All 8",
			"Hosts 2",
			"Machines 2",
			"Containers 3",
			"Servers 1",
		]);
		expect(placeTabs(places().slice(0, 2)).map((t) => t.id)).toEqual([
			"all",
			"host",
			"vm",
		]);
	});

	it("puts containers under their stack and what is not running last", () => {
		expect(titles(placeSections(places(), "all", ""))).toEqual([
			["Hosts", ["neo-host"]],
			["Machines", ["web-01"]],
			["cloud", ["nextcloud"]],
			["media", ["jellyfin"]],
			["Containers", ["lone"]],
			["Servers", ["Backup server"]],
			// what can still be tried stands before what cannot
			["Not running", ["old-nas", "build-02"]],
		]);
	});

	it("shows one kind, and searches the name, the stack, the kind and the address", () => {
		expect(titles(placeSections(places(), "vm", "")).map(([t]) => t)).toEqual([
			"Machines",
			"Not running",
		]);
		expect(titles(placeSections(places(), "all", "MEDIA"))).toEqual([
			["media", ["jellyfin"]],
		]);
		expect(titles(placeSections(places(), "all", "1.50"))).toEqual([
			["Servers", ["Backup server"]],
		]);
		expect(titles(placeSections(places(), "all", "machine"))).toEqual([
			["Machines", ["web-01"]],
			["Not running", ["build-02"]],
		]);
		expect(placeSections(places(), "all", "nothing here")).toEqual([]);
	});

	it("sorts a server that cannot be used after the others", () => {
		const two: TerminalTarget[] = [
			{ id: "srv-00000001", label: "a", kind: "server" },
			{ id: "srv-00000002", label: "b", kind: "server" },
		];
		const found = toPlaces(two, {
			reasonOf: (t) => (t.label === "a" ? "Not signed in" : undefined),
		});
		expect(titles(placeSections(found, "all", ""))).toEqual([
			["Servers", ["b", "a"]],
		]);
	});
});
