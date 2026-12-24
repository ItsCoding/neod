import { defaultDesktopPrefs } from "@neo/shared";
import {
	act,
	cleanup,
	fireEvent,
	screen,
	waitFor,
	within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { RECENTS_KEY } from "@/features/native/recents";
import { appsFor } from "./builtin-apps";
import { DesktopShell } from "./DesktopShell";
import { renderDesktop, testController } from "./test-utils";

// What the shell does with the address of the page (native UI spec 4.3 after the removal of the classic layout): it opens the
// page of the loaded address or the start app, and tells the entry which page the focused window shows.

const FEATURES = [
	"home",
	"machines",
	"docker",
	"terminal",
	"settings",
] as const;

function renderShell(
	props: Partial<Parameters<typeof DesktopShell>[0]> = {},
	controller = testController({ pins: ["machines"] }),
) {
	const view = renderDesktop(
		<DesktopShell
			apps={appsFor([...FEATURES])}
			renderWindow={({ href }) => <p>page at {href}</p>}
			{...props}
			controller={controller}
		/>,
		controller,
	);
	return { ...view, controller };
}

const windows = (c: ReturnType<typeof testController>) =>
	Object.values(c.store.getState().windows);
const hrefs = (c: ReturnType<typeof testController>) =>
	windows(c).map((w) => w.href);

beforeEach(() => localStorage.clear());

describe("DesktopShell: the page address", () => {
	it("opens the page of the loaded address in the window of its app", async () => {
		const { controller } = renderShell({ initialOpen: "/docker/immich/logs" });
		await waitFor(() =>
			expect(hrefs(controller)).toEqual(["/docker/immich/logs"]),
		);
		expect(windows(controller)[0]?.app).toBe("docker");
	});

	it("opens the Overview when the address names no page (the start app)", async () => {
		const { controller } = renderShell();
		await waitFor(() => expect(hrefs(controller)).toEqual(["/home"]));
	});

	it("opens the Overview when the address is not a page of this host", async () => {
		const { controller } = renderShell({
			initialOpen: "https://evil.example/",
		});
		await waitFor(() => expect(hrefs(controller)).toEqual(["/home"]));
	});

	it("opens the Overview when the address is a page of an app this host does not have", async () => {
		const { controller } = renderShell({
			apps: appsFor(["home", "machines"]),
			initialOpen: "/docker/blog",
		});
		await waitFor(() => expect(hrefs(controller)).toEqual(["/home"]));
	});

	it("Open at start on the last app keeps the restored windows as they are", async () => {
		const controller = testController({ pins: [] });
		controller.open({
			app: "machines",
			key: "machines",
			href: "/machines",
			title: "Machines",
			size: { w: 600, h: 400 },
			min: { w: 300, h: 200 },
		});
		renderShell(
			{ serverPrefs: { ...defaultDesktopPrefs(), startApp: "last" } },
			controller,
		);
		await screen.findByRole("region", { name: "Machines" });
		expect(hrefs(controller)).toEqual(["/machines"]);
	});

	it("Open at start on the last app opens the app used last when no window is open", async () => {
		localStorage.setItem(RECENTS_KEY, JSON.stringify(["builtin:docker"]));
		const { controller } = renderShell({
			serverPrefs: { ...defaultDesktopPrefs(), startApp: "last" },
		});
		await waitFor(() => expect(hrefs(controller)).toEqual(["/docker"]));
	});

	it("Open at start on the last app with nothing used yet opens the Overview", async () => {
		const { controller } = renderShell({
			serverPrefs: { ...defaultDesktopPrefs(), startApp: "last" },
		});
		await waitFor(() => expect(hrefs(controller)).toEqual(["/home"]));
	});

	it("waits for the server's preferences before it chooses the start app, a deep link does not wait", async () => {
		localStorage.setItem(RECENTS_KEY, JSON.stringify(["builtin:docker"]));
		const view = renderShell({ prefsKnown: false });
		await screen.findByRole("toolbar", { name: "Dock" });
		await new Promise((resolve) => setTimeout(resolve, 30));
		expect(windows(view.controller)).toHaveLength(0);

		const deep = renderShell({
			prefsKnown: false,
			initialOpen: "/machines",
		});
		await waitFor(() => expect(hrefs(deep.controller)).toEqual(["/machines"]));
	});

	it("Open at start on the Overview brings the Overview forward over restored windows", async () => {
		const controller = testController({ pins: [] });
		controller.open({
			app: "machines",
			key: "machines",
			href: "/machines",
			title: "Machines",
			size: { w: 600, h: 400 },
			min: { w: 300, h: 200 },
		});
		renderShell({}, controller);
		await waitFor(() => expect(hrefs(controller)).toContain("/home"));
		const focused = controller.store.getState().focused;
		expect(controller.store.getState().windows[focused ?? ""]?.href).toBe(
			"/home",
		);
	});
});

describe("DesktopShell: G then a letter opens or focuses that app", () => {
	const press = (key: string, target: Element = document.body) =>
		fireEvent.keyDown(target, { key, code: `Key${key.toUpperCase()}` });
	const quiet = async (controller: ReturnType<typeof testController>) => {
		// The Overview opened as the start app is the one window there is; the chords act on top of it.
		await waitFor(() => expect(hrefs(controller)).toEqual(["/home"]));
	};

	it("G then M opens Machines", async () => {
		const { controller } = renderShell();
		await quiet(controller);
		press("g");
		press("m");
		await waitFor(() => expect(hrefs(controller)).toContain("/machines"));
	});

	it("G then M brings an open Machines window forward without moving it off its screen", async () => {
		const { controller } = renderShell({
			initialOpen: "/machines/web01/hardware",
		});
		await waitFor(() =>
			expect(hrefs(controller)).toEqual(["/machines/web01/hardware"]),
		);
		press("g");
		press("h");
		await waitFor(() => expect(hrefs(controller)).toContain("/home"));
		press("g");
		press("m");
		await waitFor(() => {
			const focused = controller.store.getState().focused;
			expect(controller.store.getState().windows[focused ?? ""]?.href).toBe(
				"/machines/web01/hardware",
			);
		});
		expect(windows(controller)).toHaveLength(2);
	});

	it("is not taken while typing in a field", async () => {
		const { controller } = renderShell();
		await quiet(controller);
		const input = document.createElement("input");
		document.body.append(input);
		press("g", input);
		press("m", input);
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(hrefs(controller)).toEqual(["/home"]);
		input.remove();
	});

	it("is not taken with a dialog open", async () => {
		const { controller } = renderShell();
		await quiet(controller);
		const dialog = document.createElement("div");
		dialog.setAttribute("role", "dialog");
		document.body.append(dialog);
		press("g");
		press("m");
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(hrefs(controller)).toEqual(["/home"]);
		dialog.remove();
	});

	it("the G is forgotten after a second", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		try {
			const { controller } = renderShell();
			await quiet(controller);
			press("g");
			vi.setSystemTime(Date.now() + 1100);
			press("m");
			expect(hrefs(controller)).toEqual(["/home"]);
		} finally {
			vi.useRealTimers();
		}
	});

	it("G then B opens the Backups app when the host has it, and does nothing when it has not", async () => {
		const withBackups = renderShell({
			apps: appsFor([...FEATURES, "settings.backups"]),
		});
		await quiet(withBackups.controller);
		press("g");
		press("b");
		await waitFor(() =>
			expect(hrefs(withBackups.controller)).toContain("/backups"),
		);
		withBackups.unmount();

		const without = renderShell();
		await quiet(without.controller);
		press("g");
		press("b");
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(hrefs(without.controller)).toEqual(["/home"]);
	});
});

// What the classic command palette found, the launcher finds (native UI spec 12.2).
describe("DesktopShell: the launcher has the classic palette's entries", () => {
	const search = async (text: string, features = [...FEATURES]) => {
		const user = userEvent.setup();
		const view = renderShell({ apps: appsFor(features) });
		await waitFor(() => expect(hrefs(view.controller)).toEqual(["/home"]));
		await user.keyboard("{Control>}k{/Control}");
		const input = await screen.findByRole("combobox", { name: /Search apps/ });
		await user.type(input, text);
		return { user, view };
	};
	const options = () => screen.getAllByRole("option").map((o) => o.textContent);

	it("Host terminal opens a shell on the host", async () => {
		const { user, view } = await search("host terminal");
		expect(options()[0]).toContain("Host terminal");
		await user.keyboard("{Enter}");
		await waitFor(() =>
			expect(hrefs(view.controller)).toContain("/terminal/new?target=host"),
		);
	});

	it("New machine and New stack are offered", async () => {
		await search("new machine");
		expect(options().join("|")).toContain("New machine");
		cleanup();
		await search("new stack");
		expect(options().join("|")).toContain("New stack");
	});

	it("Toggle theme sets the opposite of the applied theme as an explicit choice", async () => {
		const { user } = await search("theme");
		await user.keyboard("{Enter}");
		await waitFor(() =>
			expect(localStorage.getItem("neo-theme")).not.toBeNull(),
		);
	});

	it("Keyboard shortcuts opens the list, with the G chords", async () => {
		const { user } = await search("keyboard shortcuts");
		await user.keyboard("{Enter}");
		const dialog = await screen.findByRole("dialog", {
			name: "Keyboard shortcuts",
		});
		expect(within(dialog).getByText("Go to Machines")).toBeTruthy();
	});

	it.each([
		["libvirt", "Machines", ["home", "machines"]],
		["compose", "Docker", ["home", "docker"]],
		["restore", "Backups", ["home", "settings.backups"]],
		["preferences", "Settings", ["home", "settings"]],
	] as const)(
		"a page is found by its words: %s finds %s",
		async (word, label, features) => {
			await search(word, [...features] as never);
			expect(options().join("|")).toContain(label);
		},
	);
});

describe("DesktopShell: onLocationChange", () => {
	it("says which page the deep link opened, and not the restored window that was focused before it", async () => {
		const controller = testController({ pins: [] });
		controller.open({
			app: "machines",
			key: "machines",
			href: "/machines",
			title: "Machines",
			size: { w: 600, h: 400 },
			min: { w: 300, h: 200 },
		});
		const onLocationChange = vi.fn();
		renderShell(
			{ initialOpen: "/docker/immich/logs", onLocationChange },
			controller,
		);
		await waitFor(() =>
			expect(onLocationChange).toHaveBeenLastCalledWith("/docker/immich/logs"),
		);
		expect(onLocationChange).not.toHaveBeenCalledWith("/machines");
	});

	it("follows the focus from one window to another", async () => {
		const onLocationChange = vi.fn();
		const { controller } = renderShell({ onLocationChange });
		await waitFor(() =>
			expect(onLocationChange).toHaveBeenLastCalledWith("/home"),
		);
		const dock = await screen.findByRole("toolbar", { name: "Dock" });
		fireEvent.click(within(dock).getByRole("button", { name: "Machines" }));
		await waitFor(() =>
			expect(onLocationChange).toHaveBeenLastCalledWith("/machines"),
		);
		expect(windows(controller)).toHaveLength(2);
		// The Overview window is focused again: its page address is the one in the address bar.
		const overview = windows(controller).find((w) => w.app === "home");
		controller.store.dispatch({ type: "focus", id: overview?.id ?? "" });
		await waitFor(() =>
			expect(onLocationChange).toHaveBeenLastCalledWith("/home"),
		);
	});

	// G7 M-5: a reload must not reopen the window the owner just closed.
	it("clears the address (to /) when the last window with a page closes, and says the page again when one opens", async () => {
		const onLocationChange = vi.fn();
		const { controller } = renderShell({ onLocationChange });
		await waitFor(() =>
			expect(onLocationChange).toHaveBeenLastCalledWith("/home"),
		);
		const win = windows(controller)[0];
		controller.store.dispatch({ type: "close", id: win?.id ?? "" });
		await waitFor(() => expect(onLocationChange).toHaveBeenLastCalledWith("/"));
		expect(windows(controller)).toHaveLength(0);
		const dock = await screen.findByRole("toolbar", { name: "Dock" });
		fireEvent.click(within(dock).getByRole("button", { name: "Machines" }));
		await waitFor(() =>
			expect(onLocationChange).toHaveBeenLastCalledWith("/machines"),
		);
	});

	it("keeps the address while another window with a page is open", async () => {
		const onLocationChange = vi.fn();
		const { controller } = renderShell({ onLocationChange });
		await waitFor(() =>
			expect(onLocationChange).toHaveBeenLastCalledWith("/home"),
		);
		const dock = await screen.findByRole("toolbar", { name: "Dock" });
		fireEvent.click(within(dock).getByRole("button", { name: "Machines" }));
		await waitFor(() =>
			expect(onLocationChange).toHaveBeenLastCalledWith("/machines"),
		);
		const machines = windows(controller).find((w) => w.app === "machines");
		controller.store.dispatch({ type: "close", id: machines?.id ?? "" });
		await waitFor(() =>
			expect(onLocationChange).toHaveBeenLastCalledWith("/home"),
		);
		expect(onLocationChange).not.toHaveBeenCalledWith("/");
	});

	it("does not touch the address before any page was opened", async () => {
		const onLocationChange = vi.fn();
		const controller = testController({ pins: [] });
		renderShell({ onLocationChange, prefsKnown: false }, controller);
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(onLocationChange).not.toHaveBeenCalled();
	});

	it("follows the page a window moves to", async () => {
		const onLocationChange = vi.fn();
		const { controller } = renderShell({ onLocationChange });
		await waitFor(() =>
			expect(onLocationChange).toHaveBeenLastCalledWith("/home"),
		);
		const win = windows(controller)[0];
		controller.store.dispatch({
			type: "navigate",
			id: win?.id ?? "",
			href: "/home?range=24h",
			key: "home",
		});
		await waitFor(() =>
			expect(onLocationChange).toHaveBeenLastCalledWith("/home?range=24h"),
		);
	});
});

describe("DesktopShell: the address and several desktops", () => {
	const two = () => {
		const controller = testController({ pins: [] });
		controller.open({
			app: "home",
			key: "home",
			href: "/home",
			title: "Overview",
		});
		controller.store.dispatch({ type: "addDesk", go: true });
		return controller;
	};

	it("opening the start app never moves the view to the desktop that has it", async () => {
		const controller = two();
		renderShell({}, controller);
		await waitFor(() => expect(windows(controller)).toHaveLength(1));
		expect(controller.store.getState().desk).toBe(2);
		expect(controller.store.getState().focused).toBeNull();
	});

	it("names no page of another desktop, so a reload stays where the owner is", async () => {
		const onLocationChange = vi.fn();
		const controller = two();
		controller.store.dispatch({ type: "gotoDesk", desk: 1 });
		renderShell({ onLocationChange, initialOpen: "/home" }, controller);
		await waitFor(() =>
			expect(onLocationChange).toHaveBeenLastCalledWith("/home"),
		);
		act(() => controller.store.dispatch({ type: "gotoDesk", desk: 2 }));
		expect(onLocationChange).toHaveBeenLastCalledWith("/");
		act(() => controller.store.dispatch({ type: "gotoDesk", desk: 1 }));
		expect(onLocationChange).toHaveBeenLastCalledWith("/home");
	});
});
