import { DEFAULT_DESKTOP_PREFS, type DesktopPrefs } from "@neo/shared";
import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { ToastProvider } from "@/components/ui/toast";
import { ThemeProvider } from "@/lib/theme";
import { DesktopProvider } from "./context";
import { computeArea, DesktopShell } from "./DesktopShell";
import { PLACEHOLDER_APPS } from "./test-apps";
import { renderDesktop, testController } from "./test-utils";

// The Dock is `placement.dock` of the server prefs; the placeholder apps are pinned by their built-in refs.
const prefs = (over: Partial<DesktopPrefs> = {}): DesktopPrefs => {
	const base = structuredClone(DEFAULT_DESKTOP_PREFS);
	return {
		...base,
		placement: {
			...base.placement,
			dock: ["builtin:notes", "builtin:counter"],
		},
		...over,
	};
};

function renderShell(serverPrefs?: DesktopPrefs, onPrefsChange?: () => void) {
	const controller = testController({ pins: ["notes", "counter"] });
	const ui = (p?: DesktopPrefs) => (
		<DesktopShell
			apps={PLACEHOLDER_APPS}
			controller={controller}
			serverPrefs={p}
			onPrefsChange={onPrefsChange}
		/>
	);
	const view = renderDesktop(ui(serverPrefs), controller);
	// `rerender` replaces the whole tree, so the providers of `renderDesktop` are put around it again.
	const again = (p: DesktopPrefs) =>
		view.rerender(
			<ThemeProvider>
				<ToastProvider>
					<DesktopProvider controller={controller}>{ui(p)}</DesktopProvider>
				</ToastProvider>
			</ThemeProvider>,
		);
	return {
		...view,
		controller,
		root: () => document.querySelector(".wm-desktop") as HTMLElement,
		wall: () => document.querySelector(".wm-wall") as HTMLElement,
		update: again,
	};
}

describe("the desktop reacts to the preferences", () => {
	it("an accent other than neod overrides the accent tokens on the desktop root only", () => {
		const { root } = renderShell(prefs({ accent: "violet" }));
		// the default theme is dark
		expect(root().style.getPropertyValue("--accent")).toBe("#a78bfa");
		expect(root().style.getPropertyValue("--accent-rgb")).toBe("167, 139, 250");
		expect(root().dataset.accent).toBe("violet");
		expect(document.documentElement.style.getPropertyValue("--accent")).toBe(
			"",
		);
	});

	it("neod sets nothing: the tokens stay as they are", () => {
		const { root } = renderShell(prefs({ accent: "neo" }));
		expect(root().style.getPropertyValue("--accent")).toBe("");
	});

	it("a preset wallpaper is drawn; the neod watermark belongs to the neod preset", () => {
		const { wall, update } = renderShell(prefs());
		expect(wall().dataset.wall).toBe("neo");
		expect(wall().style.background).toBe("");
		update(prefs({ wallpaper: { kind: "preset", id: "aurora" } }));
		expect(wall().dataset.wall).toBe("aurora");
		expect(wall().style.background).toContain("radial-gradient");
	});

	it("a custom wallpaper is the stored picture, fetched from the server by its hash", () => {
		const hash = "d".repeat(64);
		const { wall } = renderShell(
			prefs({ wallpaper: { kind: "custom", hash } }),
		);
		expect(wall().dataset.wall).toBe("custom");
		expect(wall().style.background).toContain(
			`url("/desktop/wallpaper/${hash}")`,
		);
	});

	it("the Dock follows its position", () => {
		const { root } = renderShell(
			prefs({ dock: { ...DEFAULT_DESKTOP_PREFS.dock, position: "right" } }),
		);
		expect(root().dataset.dock).toBe("right");
		expect(screen.getByRole("toolbar", { name: "Dock" }).className).toContain(
			"wm-dock-right",
		);
	});

	it("an auto-hiding Dock is marked, reserves no room and comes back for an open menu", async () => {
		const user = userEvent.setup();
		const hidden = prefs({
			dock: { ...DEFAULT_DESKTOP_PREFS.dock, autoHide: true },
		});
		renderShell(hidden);
		const dock = screen.getByRole("toolbar", { name: "Dock" });
		expect(dock.getAttribute("data-autohide")).toBe("true");
		expect(dock.hasAttribute("data-menu")).toBe(false);
		fireEvent.contextMenu(screen.getByRole("button", { name: "Counter" }));
		await screen.findByRole("menuitem", { name: "Magnification" });
		expect(dock.getAttribute("data-menu")).toBe("open");
		await user.keyboard("{Escape}");

		const area = (p: DesktopPrefs) => computeArea(1000, 600, p);
		expect(area(prefs())).toEqual({ x: 0, y: 0, w: 1000, h: 600 - 52 - 36 });
		expect(area(hidden)).toEqual({ x: 0, y: 0, w: 1000, h: 600 });
		const left = (autoHide: boolean) =>
			area(
				prefs({
					dock: { ...DEFAULT_DESKTOP_PREFS.dock, position: "left", autoHide },
				}),
			);
		expect(left(false)).toEqual({ x: 88, y: 0, w: 912, h: 600 });
		expect(left(true)).toEqual({ x: 0, y: 0, w: 1000, h: 600 });
	});

	it("the Dock size is the icon size", () => {
		renderShell(prefs({ dock: { ...DEFAULT_DESKTOP_PREFS.dock, size: 70 } }));
		const dock = screen.getByRole("toolbar", { name: "Dock" });
		expect(dock.style.getPropertyValue("--dk")).toBe("70px");
	});

	it("animations: off stops all motion, reduced stops the windows' only, full neither", () => {
		const { root, update } = renderShell(prefs({ animations: "off" }));
		expect(root().classList.contains("no-anim")).toBe(true);
		expect(root().classList.contains("reduce-anim")).toBe(false);
		update(prefs({ animations: "reduced" }));
		expect(root().classList.contains("no-anim")).toBe(false);
		expect(root().classList.contains("reduce-anim")).toBe(true);
		update(prefs({ animations: "full" }));
		expect(root().classList.contains("no-anim")).toBe(false);
		expect(root().classList.contains("reduce-anim")).toBe(false);
	});

	it("a value that arrives from the server replaces the one the first paint used", () => {
		const { controller, update } = renderShell();
		expect(controller.prefs.get().accent).toBe("neo");
		update(prefs({ accent: "teal", defaultView: "desktop" }));
		expect(controller.prefs.get().accent).toBe("teal");
		expect(controller.prefs.get().defaultView).toBe("desktop");
	});

	it("a change made in the shell goes to onPrefsChange (and only that: server values do not echo back)", async () => {
		const user = userEvent.setup();
		const onChange = vi.fn();
		// No controller is passed, as in the app: the shell builds its own and wires `onPrefsChange` into it.
		const ui = (p: DesktopPrefs) => (
			<ThemeProvider>
				<ToastProvider>
					<DesktopShell
						apps={PLACEHOLDER_APPS}
						pins={["counter"]}
						serverPrefs={p}
						onPrefsChange={onChange}
					/>
				</ToastProvider>
			</ThemeProvider>
		);
		const { rerender } = render(ui(prefs()));
		rerender(ui(prefs({ accent: "green" })));
		expect(onChange).not.toHaveBeenCalled();
		fireEvent.contextMenu(screen.getByRole("button", { name: "Counter" }));
		await user.click(
			await screen.findByRole("menuitem", { name: "Magnification" }),
		);
		expect(onChange).toHaveBeenCalledTimes(1);
		const sent = onChange.mock.calls[0]?.[0] as DesktopPrefs;
		expect(sent.dock.magnification.enabled).toBe(false);
		// the whole object, accent included
		expect(sent.accent).toBe("green");
	});
});
