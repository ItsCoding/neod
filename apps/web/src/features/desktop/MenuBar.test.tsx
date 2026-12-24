import { act, fireEvent, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mockViewport } from "@/test/media";
import { formatClock } from "./Clock";
import { MenuBar } from "./MenuBar";
import { PLACEHOLDER_APPS } from "./test-apps";
import { openWindow, renderDesktop, testController } from "./test-utils";

const noop = () => {};

function renderBar(props: Partial<Parameters<typeof MenuBar>[0]> = {}) {
	const controller = testController();
	renderDesktop(
		<MenuBar
			apps={PLACEHOLDER_APPS}
			onLauncher={noop}
			onShortcuts={noop}
			{...props}
		/>,
		controller,
	);
	return controller;
}

describe("MenuBar", () => {
	beforeEach(() => {
		vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
		vi.setSystemTime(new Date(2026, 9, 25, 18, 42, 10));
	});
	afterEach(() => {
		vi.useRealTimers();
	});

	it("shows the neod name when no window is focused", () => {
		renderBar();
		expect(screen.getByText("neod")).toBeTruthy();
	});

	it("shows the focused window as the app name and follows the focus", () => {
		const controller = renderBar();
		let a = "";
		act(() => {
			a = openWindow(controller, "notes", { title: "Shopping list" }) ?? "";
			openWindow(controller, "counter", { title: "Counter" });
		});
		const bar = screen.getByRole("toolbar", { name: "Menu bar" });
		expect(within(bar).getByRole("button", { name: "Counter" })).toBeTruthy();
		act(() => controller.store.dispatch({ type: "focus", id: a }));
		expect(
			within(bar).getByRole("button", { name: "Shopping list" }),
		).toBeTruthy();
		act(() => controller.store.dispatch({ type: "blur" }));
		expect(within(bar).getByText("neod")).toBeTruthy();
	});

	it("shows the clock and keeps it ticking", () => {
		renderBar();
		const shown = formatClock(new Date(2026, 9, 25, 18, 42, 10));
		expect(screen.getByText(shown)).toBeTruthy();
		act(() => {
			vi.advanceTimersByTime(60_000);
		});
		expect(
			screen.getByText(formatClock(new Date(2026, 9, 25, 18, 43, 10))),
		).toBeTruthy();
	});

	it("renders status items: a button with a count and a plain status", () => {
		const onClick = vi.fn();
		renderBar({
			status: [
				{ id: "host", label: "Host neo-host", text: "neo-host", tone: "ok" },
				{
					id: "alerts",
					label: "Alerts",
					icon: "alert-circle",
					count: 2,
					onClick,
				},
			],
		});
		expect(screen.getByRole("status", { name: "Host neo-host" })).toBeTruthy();
		const alerts = screen.getByRole("button", { name: "Alerts" });
		expect(within(alerts).getByText("2")).toBeTruthy();
		fireEvent.click(alerts);
		expect(onClick).toHaveBeenCalledTimes(1);
	});

	it("the search button opens the launcher", () => {
		const onLauncher = vi.fn();
		renderBar({ onLauncher });
		fireEvent.click(screen.getByRole("button", { name: "Search" }));
		expect(onLauncher).toHaveBeenCalled();
	});

	describe("menus", () => {
		// Radix menus open on pointer events; fake timers would stall user-event.
		beforeEach(() => {
			vi.useRealTimers();
		});

		it("the Window menu minimizes, zooms and tiles the focused window", async () => {
			const user = userEvent.setup();
			const controller = renderBar();
			const id = openWindow(controller, "counter") ?? "";
			const state = () => controller.store.getState().windows[id]?.state;
			await user.click(await screen.findByRole("button", { name: "Window" }));
			await user.click(await screen.findByRole("menuitem", { name: /^Zoom/ }));
			expect(state()).toBe("maximized");
			await user.click(await screen.findByRole("button", { name: "Window" }));
			await user.click(
				await screen.findByRole("menuitem", { name: /^Restore/ }),
			);
			expect(state()).toBe("normal");
			await user.click(await screen.findByRole("button", { name: "Window" }));
			await user.click(
				await screen.findByRole("menuitem", { name: /^Left half/ }),
			);
			expect(state()).toBe("tiled");
			await user.click(await screen.findByRole("button", { name: "Window" }));
			await user.click(
				await screen.findByRole("menuitem", { name: /^Minimize/ }),
			);
			expect(state()).toBe("minimized");
		});

		it("the Window menu disables window commands without a focused window", async () => {
			const user = userEvent.setup();
			renderBar();
			await user.click(await screen.findByRole("button", { name: "Window" }));
			const minimize = await screen.findByRole("menuitem", {
				name: /^Minimize/,
			});
			expect(minimize.getAttribute("aria-disabled")).toBe("true");
		});

		it("the Window menu lists the windows and focuses the chosen one", async () => {
			const user = userEvent.setup();
			const controller = renderBar();
			const a = openWindow(controller, "counter", { title: "Counter" }) ?? "";
			openWindow(controller, "list", { title: "Long list" });
			await user.click(await screen.findByRole("button", { name: "Window" }));
			await user.click(
				await screen.findByRole("menuitem", { name: /Counter/ }),
			);
			expect(controller.store.getState().focused).toBe(a);
		});

		it("the app menu offers New window for multi-instance apps", async () => {
			const user = userEvent.setup();
			const controller = renderBar();
			act(() => {
				openWindow(controller, "notes", { title: "Notes", single: false });
			});
			await user.click(screen.getByRole("button", { name: "Notes" }));
			await user.click(
				await screen.findByRole("menuitem", { name: "New window" }),
			);
			expect(Object.keys(controller.store.getState().windows)).toHaveLength(2);
		});

		it("the neod menu has About neod and Desktop settings; no Classic view (there is no classic layout) and no Lock or second Log out", async () => {
			const user = userEvent.setup();
			const onAbout = vi.fn();
			const onDesktopSettings = vi.fn();
			const onLogout = vi.fn();
			renderBar({ onAbout, onDesktopSettings, onLogout });
			await user.click(screen.getByRole("button", { name: "neod menu" }));
			expect(
				await screen.findByRole("menuitem", { name: "Desktop settings" }),
			).toBeTruthy();
			expect(
				screen.queryByRole("menuitem", { name: "Classic view" }),
			).toBeNull();
			// Ending the session is the account menu's Log out, once.
			expect(screen.queryByRole("menuitem", { name: /Lock/ })).toBeNull();
			expect(screen.queryByRole("menuitem", { name: /Log out/ })).toBeNull();
			await user.click(screen.getByRole("menuitem", { name: "About neod" }));
			expect(onAbout).toHaveBeenCalled();
			expect(onLogout).not.toHaveBeenCalled();
		});

		it("the account menu has Settings, the command menu (the launcher), the theme, the shortcuts and Log out, and no Desktop view / Classic view", async () => {
			const user = userEvent.setup();
			const onLauncher = vi.fn();
			const onShortcuts = vi.fn();
			const onSettings = vi.fn();
			renderBar({ onLauncher, onShortcuts, onSettings, onLogout: noop });
			await user.click(screen.getByRole("button", { name: "Account menu" }));
			expect(await screen.findByRole("group", { name: "Theme" })).toBeTruthy();
			expect(screen.queryByText("Desktop view")).toBeNull();
			expect(
				screen.queryByRole("menuitem", { name: "Classic view" }),
			).toBeNull();
			await user.click(screen.getByRole("menuitem", { name: /Settings/ }));
			expect(onSettings).toHaveBeenCalled();
			await user.click(screen.getByRole("button", { name: "Account menu" }));
			await user.click(
				await screen.findByRole("menuitem", { name: /Command menu/ }),
			);
			expect(onLauncher).toHaveBeenCalled();
			await user.click(screen.getByRole("button", { name: "Account menu" }));
			await user.click(
				await screen.findByRole("menuitem", { name: /Keyboard shortcuts/ }),
			);
			expect(onShortcuts).toHaveBeenCalled();
			await user.click(screen.getByRole("button", { name: "Account menu" }));
			expect(
				await screen.findByRole("menuitem", { name: /Log out/ }),
			).toBeTruthy();
		});

		it("the account menu has no Settings row when the host has no Settings app", async () => {
			const user = userEvent.setup();
			renderBar();
			await user.click(screen.getByRole("button", { name: "Account menu" }));
			await screen.findByRole("group", { name: "Theme" });
			expect(screen.queryByRole("menuitem", { name: /Settings/ })).toBeNull();
		});

		describe("the theme in the account menu", () => {
			const choose = async (name: "Auto" | "Light" | "Dark") => {
				const user = userEvent.setup();
				await user.click(screen.getByRole("button", { name: "Account menu" }));
				const group = await screen.findByRole("group", { name: "Theme" });
				await user.click(within(group).getByRole("button", { name }));
				await user.keyboard("{Escape}");
			};

			it("offers Auto, Light and Dark, Auto being the choice of a fresh browser", async () => {
				renderBar();
				const user = userEvent.setup();
				await user.click(screen.getByRole("button", { name: "Account menu" }));
				const group = await screen.findByRole("group", { name: "Theme" });
				const pressed = within(group)
					.getAllByRole("button")
					.map((b) => [
						b.getAttribute("aria-label"),
						b.getAttribute("aria-pressed"),
					]);
				expect(pressed).toEqual([
					["Auto", "true"],
					["Light", "false"],
					["Dark", "false"],
				]);
			});

			it("Light applies the light theme, Dark brings dark back", async () => {
				renderBar();
				await choose("Light");
				expect(document.documentElement.dataset.theme).toBe("light");
				expect(localStorage.getItem("neo-theme")).toBe("light");
				await choose("Dark");
				expect(document.documentElement.dataset.theme).toBe("dark");
			});

			it("Auto follows the system again, live", async () => {
				const system = mockViewport(true, { scheme: "light" });
				renderBar();
				await choose("Dark");
				expect(document.documentElement.dataset.theme).toBe("dark");
				await choose("Auto");
				expect(document.documentElement.dataset.theme).toBe("light");
				system.setScheme("dark");
				expect(document.documentElement.dataset.theme).toBe("dark");
			});
		});

		it("the account menu opens the shortcut list", async () => {
			const user = userEvent.setup();
			const onShortcuts = vi.fn();
			renderBar({ onShortcuts });
			await user.click(screen.getByRole("button", { name: "Account menu" }));
			await user.click(
				await screen.findByRole("menuitem", { name: /Keyboard shortcuts/ }),
			);
			expect(onShortcuts).toHaveBeenCalled();
		});
	});
});
