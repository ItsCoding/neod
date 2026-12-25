import { render, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { BUILTIN_APPS } from "./builtin-apps";
import { GO_KEYS } from "./keyboard";
import { desktopShortcuts, ShortcutsDialog } from "./ShortcutsDialog";

describe("the Terminal's group", () => {
	it("lists its keys under its own heading, and not on a host without the Terminal", () => {
		const open = (apps: string[]) =>
			render(<ShortcutsDialog open onOpenChange={() => {}} apps={apps} />);
		const first = open(["terminal"]);
		const group = screen.getByRole("region", { name: "Terminal" });
		expect(within(group).getByText("Close the tab")).toBeTruthy();
		expect(
			within(group).getByText("Rename the tab that has the focus"),
		).toBeTruthy();
		first.unmount();
		open(["home"]);
		expect(screen.queryByRole("region", { name: "Terminal" })).toBeNull();
	});
});

describe("desktopShortcuts", () => {
	it("lists the G chords of the apps that exist, in the order of the registry", () => {
		const rows = desktopShortcuts("other", [
			"home",
			"machines",
			"docker",
			"terminal",
			"settings",
		]).filter(([label]) => label.startsWith("Go to "));
		expect(rows).toEqual([
			["Go to Overview", ["G", "H"]],
			["Go to Machines", ["G", "M"]],
			["Go to Docker", ["G", "D"]],
			["Go to Terminal", ["G", "T"]],
			["Go to Settings", ["G", "S"]],
		]);
	});

	it("lists a chord for every registered app that opens a page, Network, Files, Disk and Drop included (P-48)", () => {
		const rows = desktopShortcuts("other").filter(([label]) =>
			label.startsWith("Go to "),
		);
		const labels = rows.map(([label]) => label);
		const registered = BUILTIN_APPS.filter((app) => app.launchHref);
		for (const app of registered)
			expect(labels, app.id).toContain(`Go to ${app.title}`);
		expect(labels).toEqual(
			expect.arrayContaining([
				"Go to Network",
				"Go to Files",
				"Go to Disk",
				"Go to Drop",
			]),
		);
		// One letter per app, and nothing the shell does not know.
		const letters = rows.map(([, keys]) => keys[1]);
		expect(new Set(letters).size).toBe(letters.length);
		expect(Object.values(GO_KEYS).sort()).toEqual(
			registered.map((app) => app.id).sort(),
		);
	});

	it("keeps the window chords, the launcher and the release gesture", () => {
		const labels = desktopShortcuts("mac").map(([label]) => label);
		expect(labels).toEqual(
			expect.arrayContaining([
				"Launcher",
				"Launcher (alternative)",
				"Close window",
				"App Drawer",
				"Keyboard shortcuts",
				"Release a captured keyboard",
			]),
		);
		expect(desktopShortcuts("mac")[0]).toEqual(["Launcher", ["⌘", "K"]]);
		expect(desktopShortcuts("other")[0]).toEqual(["Launcher", ["Ctrl", "K"]]);
	});

	it("writes the modifiers of one platform in every row (P-48)", () => {
		const rowsOf = (platform: "mac" | "other") =>
			desktopShortcuts(platform).filter(
				([label]) =>
					!label.startsWith("Go to ") &&
					label !== "Release a captured keyboard",
			);
		const mac = rowsOf("mac").flatMap(([, keys]) => keys);
		expect(mac).toContain("⌥");
		expect(mac).toContain("⇧");
		expect(mac).not.toContain("Alt");
		expect(mac).not.toContain("Shift");
		const other = rowsOf("other").flatMap(([, keys]) => keys);
		expect(other).toContain("Alt");
		expect(other).toContain("Shift");
		expect(other).not.toContain("⌥");
		expect(other).not.toContain("⌘");
	});
});

describe("ShortcutsDialog", () => {
	it("shows the chords of the apps it is given", () => {
		render(
			<ShortcutsDialog
				open
				onOpenChange={() => {}}
				apps={["home", "machines"]}
			/>,
		);
		const dialog = screen.getByRole("dialog");
		expect(within(dialog).getByText("Go to Machines")).toBeTruthy();
		expect(within(dialog).queryByText("Go to Docker")).toBeNull();
	});
});
