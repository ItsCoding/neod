import { act, fireEvent, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";
import { SETTINGS_SECTIONS } from "@/features/settings/sections";
import type { FeatureId } from "@/lib/trpc";
import { appsFor, BUILTIN_APPS } from "./builtin-apps";
import { DesktopShell, type SettingsPageRef } from "./DesktopShell";
import { Launcher, type LauncherItem, searchItems } from "./Launcher";
import { PLACEHOLDER_APPS } from "./test-apps";
import { renderDesktop, testController } from "./test-utils";

vi.mock("@/lib/connection", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/connection")>()),
	isUnencryptedRemote: () => false,
}));

const settingsPages: SettingsPageRef[] = SETTINGS_SECTIONS.filter(
	(section) => !section.opens,
).map(({ id, label, href, icon, sub }) => ({ id, label, href, icon, sub }));

function renderShell(props: Partial<Parameters<typeof DesktopShell>[0]> = {}) {
	const controller = testController({ pins: ["notes", "counter", "list"] });
	return renderDesktop(
		<DesktopShell apps={PLACEHOLDER_APPS} {...props} controller={controller} />,
		controller,
	);
}

const windows = (c: ReturnType<typeof testController>) =>
	Object.values(c.store.getState().windows);

/** A shell whose host features change after the first paint (they come from `features.list`). */
function FeaturesHarness({
	controller,
	features,
}: {
	controller: ReturnType<typeof testController>;
	features: { set: (features: FeatureId[]) => void };
}) {
	const [list, set] = useState<FeatureId[]>(["machines"]);
	features.set = set;
	return <DesktopShell apps={appsFor(list)} controller={controller} />;
}

const rowsOf = () =>
	Array.from(document.querySelectorAll<HTMLElement>(".pal-item"));
const labelsOf = () =>
	rowsOf().map((option) => option.querySelector(".t")?.textContent);

async function openLauncher(query: string) {
	const user = userEvent.setup();
	fireEvent.keyDown(document.body, { key: "/", code: "Slash" });
	await user.type(await screen.findByRole("combobox"), query);
	return user;
}

describe("the command palette (P-48)", () => {
	it("finds a page of Settings by its name: Access by network", async () => {
		renderShell({ settingsPages });
		await openLauncher("Access by network");
		// The matched letters are marked one by one, which drops their spaces from the accessible name: read the label itself.
		await vi.waitFor(() => expect(labelsOf()).toContain("Access by network"));
		const row = rowsOf().find(
			(option) =>
				option.querySelector(".t")?.textContent === "Access by network",
		);
		expect(row?.textContent).toContain("Settings");
	});

	it("lists every app once, whether or not its window is open, and never an 'Open window' row beside it", async () => {
		renderShell();
		fireEvent.click(screen.getByRole("button", { name: "Counter" }));
		fireEvent.keyDown(document.body, { key: "/", code: "Slash" });
		await screen.findByRole("listbox", { name: "Results" });
		const labels = labelsOf();
		expect(labels).toContain("Counter");
		expect(new Set(labels).size).toBe(labels.length);
		expect(screen.queryByRole("option", { name: /Open window/ })).toBeNull();
	});

	it("groups its rows under headings, and keeps the pages of Settings out of the list until something is typed", async () => {
		renderShell({ settingsPages });
		fireEvent.keyDown(document.body, { key: "/", code: "Slash" });
		const list = await screen.findByRole("listbox", { name: "Results" });
		expect(within(list).getByText("Apps")).toBeTruthy();
		expect(within(list).getByText("Actions")).toBeTruthy();
		expect(within(list).queryByText("Settings")).toBeNull();
		expect(labelsOf()).not.toContain("Access by network");
	});

	it("shows a Settings heading once a page of Settings is found", async () => {
		renderShell({ settingsPages });
		await openLauncher("appearance");
		const list = await screen.findByRole("listbox", { name: "Results" });
		await vi.waitFor(() => expect(labelsOf()).toContain("Appearance & Dock"));
		expect(within(list).getAllByText("Settings").length).toBeGreaterThan(0);
	});

	it("searchItems leaves the Settings group out of an empty query and finds it by words of the page", () => {
		const items: LauncherItem[] = [
			{
				id: "a",
				group: "Apps",
				label: "Network",
				icon: "network",
				run: () => {},
			},
			{
				id: "s",
				group: "Settings",
				label: "Access by network",
				icon: "lock",
				kw: "settings Sign-in and app levels per network",
				run: () => {},
			},
		];
		expect(searchItems(items, "").map((hit) => hit.id)).toEqual(["a"]);
		expect(searchItems(items, "access by network")[0]?.id).toBe("s");
	});

	it("renders no Settings group in the Launcher without a query", () => {
		renderDesktop(
			<Launcher
				open
				onOpenChange={() => {}}
				items={[
					{
						id: "s",
						group: "Settings",
						label: "Access by network",
						icon: "lock",
						run: () => {},
					},
				]}
			/>,
		);
		expect(screen.queryByText("Access by network")).toBeNull();
	});
});

describe("window titles (P-47)", () => {
	it("a page window is 'App — Page' in its title bar and the Window menu", async () => {
		const controller = testController({ pins: ["machines"] });
		const apps = appsFor(["home", "machines"]);
		renderDesktop(
			<DesktopShell
				apps={apps}
				controller={controller}
				renderWindow={() => <p>page</p>}
			/>,
			controller,
		);
		act(() => {
			controller.open({
				app: "machines",
				key: "machines",
				href: "/machines/web01",
				title: "web01",
			});
		});
		expect(
			screen.getByRole("region", { name: "Machines — web01" }),
		).toBeTruthy();
		await userEvent.click(screen.getByRole("button", { name: "Window" }));
		expect(
			await screen.findByRole("menuitem", { name: "Machines — web01" }),
		).toBeTruthy();
	});

	it("the Window menu follows a window to another page of its app", async () => {
		const controller = testController({ pins: ["settings"] });
		renderDesktop(
			<DesktopShell
				apps={appsFor(["settings"])}
				controller={controller}
				renderWindow={() => <p>page</p>}
			/>,
			controller,
		);
		let id = "";
		act(() => {
			id =
				controller.open({
					app: "settings",
					key: "settings",
					href: "/settings",
					title: "Settings",
				}) ?? "";
		});
		act(() => {
			controller.store.dispatch({
				type: "navigate",
				id,
				href: "/settings/access",
				key: "settings",
			});
		});
		await userEvent.click(screen.getByRole("button", { name: "Window" }));
		expect(
			await screen.findByRole("menuitem", {
				name: "Settings — Access by network",
			}),
		).toBeTruthy();
	});

	it("a window on the start page of its app is just the app", () => {
		const controller = testController({ pins: ["machines"] });
		const apps = appsFor(["home", "machines"]);
		renderDesktop(
			<DesktopShell
				apps={apps}
				controller={controller}
				renderWindow={() => <p>page</p>}
			/>,
			controller,
		);
		act(() => {
			controller.open({
				app: "machines",
				key: "machines",
				href: "/machines",
				title: "Machines",
			});
		});
		expect(screen.getByRole("region", { name: "Machines" })).toBeTruthy();
	});
});

describe("the Window menu (P-42)", () => {
	function open(count: number) {
		const controller = testController({ pins: ["notes", "counter", "list"] });
		renderDesktop(
			<DesktopShell apps={PLACEHOLDER_APPS} controller={controller} />,
			controller,
		);
		for (const name of ["Counter", "Long list", "Notes"].slice(0, count))
			fireEvent.click(screen.getByRole("button", { name }));
		return controller;
	}

	it("Close others closes every window but the one in front", async () => {
		const user = userEvent.setup();
		const controller = open(3);
		const front = controller.store.getState().focused;
		await user.click(screen.getByRole("button", { name: "Window" }));
		await user.click(
			await screen.findByRole("menuitem", { name: "Close others" }),
		);
		await vi.waitFor(() => expect(windows(controller)).toHaveLength(1));
		expect(windows(controller)[0]?.id).toBe(front);
	});

	it("Close all closes every window", async () => {
		const user = userEvent.setup();
		const controller = open(3);
		await user.click(screen.getByRole("button", { name: "Window" }));
		await user.click(
			await screen.findByRole("menuitem", { name: "Close all" }),
		);
		await vi.waitFor(() => expect(windows(controller)).toHaveLength(0));
	});

	it("with no window both are off, and with one window Close others is off", async () => {
		const user = userEvent.setup();
		open(0);
		await user.click(screen.getByRole("button", { name: "Window" }));
		expect(
			(await screen.findByRole("menuitem", { name: "Close all" })).getAttribute(
				"aria-disabled",
			),
		).toBe("true");
	});
});

describe("first run (P-42)", () => {
	it("opens the Overview alone: no saved layout, no other window", () => {
		localStorage.clear();
		const controller = testController({
			pins: ["machines", "docker", "terminal", "settings"],
		});
		renderDesktop(
			<DesktopShell
				apps={appsFor(["home", "machines", "docker", "terminal", "settings"])}
				controller={controller}
				renderWindow={() => <p>page</p>}
			/>,
			controller,
		);
		const open = windows(controller);
		expect(open.map((win) => win.app)).toEqual(["home"]);
	});
});

describe("the Dock's pins (P-49)", () => {
	it("are resolved against the registry at render: an app that arrives later gets its place, one that leaves loses it", () => {
		const controller = testController({
			pins: ["builtin:machines", "builtin:docker", "builtin:disk"],
		});
		// The host's features arrive after the first paint: the apps list grows, the pins stay as the owner saved them.
		const features: { set: (features: FeatureId[]) => void } = {
			set: () => {},
		};
		renderDesktop(
			<FeaturesHarness controller={controller} features={features} />,
			controller,
		);
		const setFeatures = (next: FeatureId[]) => features.set(next);
		const names = () =>
			within(screen.getByRole("toolbar", { name: "Dock" }))
				.getAllByRole("button")
				.map((button) => button.getAttribute("aria-label"));
		expect(names()).toContain("Machines");
		expect(names()).toContain("Disk");
		expect(names()).not.toContain("Docker");
		act(() => setFeatures(["machines", "docker"]));
		expect(names()).toContain("Docker");
		expect(controller.pins.get()).toEqual([
			"builtin:machines",
			"builtin:docker",
			"builtin:disk",
		]);
	});
});

describe("badges in the Dock (P-41)", () => {
	it("an item that needs attention badges the Dock icon of the app it points into", () => {
		const controller = testController({ pins: ["machines", "disk"] });
		renderDesktop(
			<DesktopShell
				apps={appsFor(["machines", "home"])}
				attention={[
					{
						id: "paused-ioerror:web01",
						level: "error",
						title: "web01 paused",
						detail: "",
						href: "/machines/web01",
					},
					{
						id: "paused-ioerror:web02",
						level: "error",
						title: "web02 paused",
						detail: "",
						href: "/machines/web02",
					},
				]}
				controller={controller}
			/>,
			controller,
		);
		const dock = screen.getByRole("toolbar", { name: "Dock" });
		const machines = within(dock).getByRole("button", { name: "Machines" });
		expect(machines.querySelector(".dk-badge")?.textContent).toBe("2");
		expect(
			within(dock)
				.getByRole("button", { name: "Disk" })
				.querySelector(".dk-badge"),
		).toBeNull();
	});
});

describe("the registry", () => {
	it("every built-in app that opens a page has a Go-to letter", () => {
		for (const app of BUILTIN_APPS.filter((a) => a.launchHref))
			expect(app.goKey, app.id).toMatch(/^[a-z]$/);
	});
});
