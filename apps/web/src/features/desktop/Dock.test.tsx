import { act, fireEvent, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { Dock } from "./Dock";
import { PLACEHOLDER_APPS } from "./test-apps";
import { renderDesktop, testController } from "./test-utils";

const renderDock = (
	pins = ["notes", "counter", "list"],
	onLauncher = vi.fn(),
) => {
	const controller = testController({ pins });
	renderDesktop(
		<Dock apps={PLACEHOLDER_APPS} onLauncher={onLauncher} />,
		controller,
	);
	return { controller, onLauncher };
};
const dockItem = (name: string) =>
	screen.getByRole("button", { name }) as HTMLButtonElement;
const windows = (controller: ReturnType<typeof testController>) =>
	Object.values(controller.store.getState().windows);

describe("Dock", () => {
	it("is a toolbar with a labelled button per pinned app and the launcher", () => {
		renderDock();
		const toolbar = screen.getByRole("toolbar", { name: "Dock" });
		const names = within(toolbar)
			.getAllByRole("button")
			.map((b) => b.getAttribute("aria-label"));
		expect(names).toEqual([
			"Notes",
			"Counter",
			"Long list",
			"Search",
			"All desktops",
		]);
	});

	it("opens an app on click and marks it running and focused", () => {
		const { controller } = renderDock();
		expect(dockItem("Counter").className).not.toContain("run");
		fireEvent.click(dockItem("Counter"));
		expect(windows(controller)).toHaveLength(1);
		expect(windows(controller)[0]?.app).toBe("counter");
		expect(dockItem("Counter").className).toContain("run");
		expect(dockItem("Counter").getAttribute("aria-pressed")).toBe("true");
		expect(dockItem("Notes").getAttribute("aria-pressed")).toBe("false");
	});

	it("a second click on the only focused window minimizes it, and the minimized window gets its own entry", () => {
		const { controller } = renderDock();
		fireEvent.click(dockItem("Counter"));
		fireEvent.click(dockItem("Counter"));
		expect(windows(controller)[0]?.state).toBe("minimized");
		const restore = dockItem("Restore Counter");
		expect(restore.className).toContain("min");
		fireEvent.click(restore);
		expect(windows(controller)[0]?.state).toBe("normal");
		expect(
			screen.queryByRole("button", { name: "Restore Counter" }),
		).toBeNull();
	});

	it("the single-instance app focuses its window; multi-instance apps open another via the menu", async () => {
		const user = userEvent.setup();
		const { controller } = renderDock();
		fireEvent.click(dockItem("Counter"));
		fireEvent.click(dockItem("Long list"));
		fireEvent.click(dockItem("Counter"));
		expect(windows(controller)).toHaveLength(2);
		expect(controller.store.getState().focused).toBe(
			windows(controller).find((w) => w.app === "counter")?.id,
		);

		fireEvent.click(dockItem("Notes"));
		fireEvent.contextMenu(dockItem("Notes"));
		await user.click(
			await screen.findByRole("menuitem", { name: "New window" }),
		);
		expect(windows(controller).filter((w) => w.app === "notes")).toHaveLength(
			2,
		);
	});

	it("shows running apps that are not pinned and drops them when closed", async () => {
		const { controller } = renderDock(["notes"]);
		act(() => {
			controller.open({ app: "list", key: "list", title: "Long list" });
		});
		expect(dockItem("Long list").className).toContain("run");
		const id = controller.store.getState().focused ?? "";
		await act(async () => {
			await controller.requestClose(id);
		});
		expect(screen.queryByRole("button", { name: "Long list" })).toBeNull();
	});

	it("shows a badge with the window badges of an app", () => {
		const { controller } = renderDock();
		fireEvent.click(dockItem("Counter"));
		const id = controller.store.getState().focused ?? "";
		act(() => controller.store.dispatch({ type: "setBadge", id, badge: 3 }));
		expect(within(dockItem("Counter")).getByText("3")).toBeTruthy();
	});

	it("the launcher button calls onLauncher", () => {
		const { onLauncher } = renderDock();
		fireEvent.click(dockItem("Search"));
		expect(onLauncher).toHaveBeenCalledTimes(1);
	});

	it("has one tab stop and moves focus between items with the arrow keys", async () => {
		const user = userEvent.setup();
		renderDock();
		const tabStops = screen
			.getAllByRole("button")
			.filter((b) => b.getAttribute("tabindex") === "0");
		expect(tabStops).toHaveLength(1);
		await user.tab();
		expect(document.activeElement).toBe(dockItem("Notes"));
		await user.keyboard("{ArrowRight}");
		expect(document.activeElement).toBe(dockItem("Counter"));
		await user.keyboard("{End}");
		expect(document.activeElement).toBe(dockItem("All desktops"));
		await user.keyboard("{ArrowRight}");
		expect(document.activeElement).toBe(dockItem("Notes"));
		await user.keyboard("{ArrowLeft}");
		expect(document.activeElement).toBe(dockItem("All desktops"));
		await user.keyboard("{Home}");
		expect(document.activeElement).toBe(dockItem("Notes"));
	});

	it("the context menu lists windows, pins and unpins", async () => {
		const user = userEvent.setup();
		const { controller } = renderDock(["notes"]);
		fireEvent.click(dockItem("Notes"));
		fireEvent.contextMenu(dockItem("Notes"));
		const menu = await screen.findByRole("menu");
		expect(
			within(menu).getByRole("menuitem", { name: /Remove from Dock/ }),
		).toBeTruthy();
		await user.click(
			within(menu).getByRole("menuitem", { name: /Remove from Dock/ }),
		);
		expect(controller.pins.get()).toEqual([]);
		// Still running, so still in the Dock.
		expect(dockItem("Notes").className).toContain("run");
		fireEvent.contextMenu(dockItem("Notes"));
		await user.click(
			await screen.findByRole("menuitem", { name: /Keep in Dock/ }),
		);
		expect(controller.pins.get()).toEqual(["builtin:notes"]);
	});

	it("Quit closes the windows of an app", async () => {
		const user = userEvent.setup();
		const { controller } = renderDock();
		fireEvent.click(dockItem("Counter"));
		fireEvent.contextMenu(dockItem("Counter"));
		await user.click(await screen.findByRole("menuitem", { name: "Quit" }));
		await vi.waitFor(() => expect(windows(controller)).toHaveLength(0));
	});

	it("Quit on an app with several windows asks one window at a time, in order, and Cancel keeps the rest", async () => {
		const user = userEvent.setup();
		const { controller } = renderDock();
		fireEvent.click(dockItem("Notes"));
		fireEvent.contextMenu(dockItem("Notes"));
		await user.click(
			await screen.findByRole("menuitem", { name: "New window" }),
		);
		fireEvent.click(dockItem("Notes"));
		fireEvent.contextMenu(dockItem("Notes"));
		await user.click(
			await screen.findByRole("menuitem", { name: "New window" }),
		);
		const ids = windows(controller)
			.filter((w) => w.app === "notes")
			.map((w) => w.id);
		expect(ids).toHaveLength(3);
		// Each window answers through a promise the test settles; the asked order is what the Dock produced.
		const asked: string[] = [];
		const settle = new Map<string, (close: boolean) => void>();
		for (const id of ids)
			controller.registerCloseGuard(
				id,
				() =>
					new Promise<boolean>((resolve) => {
						asked.push(id);
						settle.set(id, resolve);
					}),
			);
		fireEvent.contextMenu(dockItem("Notes"));
		await user.click(await screen.findByRole("menuitem", { name: "Quit" }));
		await vi.waitFor(() => expect(asked).toHaveLength(1));
		// The next window is not asked before the first answered.
		expect(asked).toHaveLength(1);
		const first = asked[0] as string;
		await act(async () => settle.get(first)?.(true));
		await vi.waitFor(() => expect(asked).toHaveLength(2));
		const second = asked[1] as string;
		expect(second).not.toBe(first);
		// Cancel on the second one: the third is never asked and stays open.
		await act(async () => settle.get(second)?.(false));
		await act(async () => {});
		expect(asked).toHaveLength(2);
		const left = windows(controller).map((w) => w.id);
		expect(left).not.toContain(first);
		expect(left).toContain(second);
		expect(left.filter((id) => ids.includes(id))).toHaveLength(2);
	});

	it("the magnification entry toggles the setting", async () => {
		const user = userEvent.setup();
		const { controller } = renderDock();
		expect(controller.prefs.get().dock.magnification.enabled).toBe(true);
		fireEvent.contextMenu(dockItem("Counter"));
		await user.click(
			await screen.findByRole("menuitem", { name: "Magnification" }),
		);
		expect(controller.prefs.get().dock.magnification.enabled).toBe(false);
	});

	it("a left or right Dock is a vertical toolbar", () => {
		const controller = testController({ pins: ["notes"] });
		controller.prefs.set({
			...controller.prefs.get(),
			dock: { ...controller.prefs.get().dock, position: "left" },
		});
		renderDesktop(
			<Dock apps={PLACEHOLDER_APPS} onLauncher={() => {}} />,
			controller,
		);
		const toolbar = screen.getByRole("toolbar", { name: "Dock" });
		expect(toolbar.getAttribute("aria-orientation")).toBe("vertical");
		expect(toolbar.className).toContain("wm-dock-left");
	});
});

describe("Dock: an app's own icon (milestone AI)", () => {
	const URL1 = "/api/desktop/icon/aaaaaaaaaaaa?v=0123456789ab";
	const WITH_ICON = PLACEHOLDER_APPS.map((app) =>
		app.id === "notes" ? { ...app, iconUrl: URL1 } : app,
	);
	const renderWith = () => {
		const controller = testController({ pins: ["notes", "counter"] });
		renderDesktop(<Dock apps={WITH_ICON} onLauncher={() => {}} />, controller);
	};

	it("draws the picture for an app that has one and the glyph for the others", () => {
		renderWith();
		const notes = screen.getByRole("button", { name: "Notes" });
		const img = notes.querySelector("img");
		expect(img?.getAttribute("src")).toBe(URL1);
		expect(img?.getAttribute("alt")).toBe("");
		expect(img?.getAttribute("loading")).toBe("lazy");
		expect(notes.querySelector("svg.i")).toBeNull();
		const counter = screen.getByRole("button", { name: "Counter" });
		expect(counter.querySelector("img")).toBeNull();
		expect(counter.querySelector("svg.i")).not.toBeNull();
		// the tile keeps its size classes: the picture sits inside the same box
		expect(notes.querySelector(".dk-t")).not.toBeNull();
	});

	it("falls back to the app's glyph when the picture does not load", () => {
		renderWith();
		const notes = screen.getByRole("button", { name: "Notes" });
		fireEvent.error(notes.querySelector("img") as HTMLImageElement);
		expect(notes.querySelector("img")).toBeNull();
		expect(notes.querySelector("svg.i")).not.toBeNull();
	});
});
