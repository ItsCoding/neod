import { DEFAULT_DESKTOP_PREFS, type DesktopPrefs } from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	createMemoryHistory,
	createRootRoute,
	createRoute,
	createRouter,
	RouterProvider,
} from "@tanstack/react-router";
import {
	act,
	fireEvent,
	render,
	screen,
	waitFor,
	within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";
import { ToastProvider } from "@/components/ui/toast";
import { DesktopProvider, OpenHrefProvider } from "@/features/desktop/context";
import { LAYOUT_KEY } from "@/features/desktop/persistence";
import { PREFS_KEY } from "@/features/desktop/prefs";
import { testController } from "@/features/desktop/test-utils";
import { WINDOW_OPTIONS_KEY } from "@/features/desktop/window-options";
import { ThemeProvider } from "@/lib/theme";
import { DesktopSettingsPage } from "./DesktopSettingsPage";

const api = vi.hoisted(() => ({
	features: { list: { query: vi.fn() } },
	desktop: {
		prefs: {
			get: { query: vi.fn() },
			set: { mutate: vi.fn() },
			reset: { mutate: vi.fn() },
		},
	},
}));
vi.mock("@/lib/trpc", () => ({ trpcClient: api }));

const wallpaper = vi.hoisted(() => ({
	encode: vi.fn(),
	upload: vi.fn(),
}));
vi.mock("@/features/desktop/wallpaper", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/features/desktop/wallpaper")>()),
	encodeWallpaper: wallpaper.encode,
	uploadWallpaper: wallpaper.upload,
}));

const HASH = "c".repeat(64);
const prefs = (over: Partial<DesktopPrefs> = {}): DesktopPrefs => ({
	...structuredClone(DEFAULT_DESKTOP_PREFS),
	...over,
});

beforeEach(() => {
	for (const fn of [
		api.features.list.query,
		api.desktop.prefs.get.query,
		api.desktop.prefs.set.mutate,
		api.desktop.prefs.reset.mutate,
		wallpaper.encode,
		wallpaper.upload,
	])
		fn.mockReset();
	api.features.list.query.mockResolvedValue([
		"home",
		"settings",
		"settings.network",
		"desktop",
	]);
	api.desktop.prefs.get.query.mockResolvedValue(prefs());
	api.desktop.prefs.set.mutate.mockImplementation(async (next) => next);
	api.desktop.prefs.reset.mutate.mockResolvedValue(prefs());
});

function renderPage(wrap: (page: ReactNode) => ReactNode = (page) => page) {
	const root = createRootRoute();
	const routeTree = root.addChildren([
		createRoute({
			getParentRoute: () => root,
			path: "/settings/appearance",
			component: () => wrap(<DesktopSettingsPage />),
		}),
		createRoute({
			getParentRoute: () => root,
			path: "/settings/security",
			component: () => <p>security page</p>,
		}),
	]);
	const router = createRouter({
		routeTree,
		history: createMemoryHistory({ initialEntries: ["/settings/appearance"] }),
	});
	const queryClient = new QueryClient({
		defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
	});
	return render(
		<ThemeProvider>
			<ToastProvider>
				<QueryClientProvider client={queryClient}>
					<RouterProvider router={router} />
				</QueryClientProvider>
			</ToastProvider>
		</ThemeProvider>,
	);
}

const radio = (name: string) =>
	screen.getByRole("radio", { name }) as HTMLInputElement;

/** The last object the page sent to the server. */
const lastSet = () => {
	const calls = api.desktop.prefs.set.mutate.mock.calls;
	return calls[calls.length - 1]?.[0] as DesktopPrefs;
};

describe("Settings > Desktop", () => {
	it("shows the stored choices", async () => {
		api.desktop.prefs.get.query.mockResolvedValue(
			prefs({
				startApp: "last",
				accent: "violet",
				animations: "off",
			}),
		);
		renderPage();
		const start = await screen.findByRole("region", { name: "Start" });
		expect(
			within(start)
				.getByRole("button", { name: "Last app" })
				.getAttribute("aria-pressed"),
		).toBe("true");
		expect(
			within(start)
				.getByRole("button", { name: "Overview" })
				.getAttribute("aria-pressed"),
		).toBe("false");
		expect(radio("Violet").checked).toBe(true);
		expect(radio("neod blue").checked).toBe(false);
		expect(
			screen.getByRole("button", { name: "Off" }).getAttribute("aria-pressed"),
		).toBe("true");
	});

	it("is a tab of the Settings strip, called Appearance & Dock", async () => {
		renderPage();
		await screen.findByRole("region", { name: "Start" });
		expect(
			await screen.findByRole("tab", { name: "Appearance & Dock" }),
		).toBeTruthy();
	});

	it("Open at start is the Overview unless the owner chose the last app", async () => {
		renderPage();
		const start = await screen.findByRole("region", { name: "Start" });
		expect(
			within(start)
				.getByRole("button", { name: "Overview" })
				.getAttribute("aria-pressed"),
		).toBe("true");
		expect(within(start).getByText("Open at start")).toBeTruthy();
		expect(screen.queryByText("Default view on login")).toBeNull();
		expect(within(start).queryByRole("button", { name: "Classic" })).toBeNull();
	});

	it("choosing the last app saves it once and keeps it in this browser's copy", async () => {
		const user = userEvent.setup();
		renderPage();
		const start = await screen.findByRole("region", { name: "Start" });
		await user.click(within(start).getByRole("button", { name: "Last app" }));
		await waitFor(() =>
			expect(api.desktop.prefs.set.mutate).toHaveBeenCalled(),
		);
		expect(api.desktop.prefs.set.mutate).toHaveBeenCalledTimes(1);
		expect(lastSet().startApp).toBe("last");
		// the other fields travel unchanged: it is the whole object
		expect(lastSet().dock).toEqual(DEFAULT_DESKTOP_PREFS.dock);
		expect(lastSet().defaultView).toBe(DEFAULT_DESKTOP_PREFS.defaultView);
		expect(JSON.parse(localStorage.getItem(PREFS_KEY) ?? "{}").startApp).toBe(
			"last",
		);
	});

	it("an accent, an animation level and a dock position each save the whole object", async () => {
		const user = userEvent.setup();
		renderPage();
		await screen.findByRole("region", { name: "Start" });
		await user.click(screen.getByRole("radio", { name: "Orange" }));
		await user.click(screen.getByRole("button", { name: "Reduced" }));
		await user.click(screen.getByRole("button", { name: "Left" }));
		await waitFor(() =>
			expect(api.desktop.prefs.set.mutate).toHaveBeenCalled(),
		);
		// all three clicks fall into one burst: one request with everything
		expect(api.desktop.prefs.set.mutate).toHaveBeenCalledTimes(1);
		expect(lastSet()).toMatchObject({
			accent: "orange",
			animations: "reduced",
			dock: { position: "left" },
		});
	});

	it("a slider drag is one request, with the last value", async () => {
		renderPage();
		const slider = (await screen.findByLabelText(
			"Dock icon size",
		)) as HTMLInputElement;
		for (const value of ["60", "64", "70", "80"])
			fireEvent.change(slider, { target: { value } });
		await waitFor(() =>
			expect(api.desktop.prefs.set.mutate).toHaveBeenCalled(),
		);
		expect(api.desktop.prefs.set.mutate).toHaveBeenCalledTimes(1);
		expect(lastSet().dock.size).toBe(80);
	});

	it("shows the dock and snapping options only when their switch is on", async () => {
		const user = userEvent.setup();
		renderPage();
		await screen.findByRole("region", { name: "Start" });
		expect(screen.getByLabelText("Magnified icon size")).toBeTruthy();
		await user.click(screen.getByRole("switch", { name: "Magnification" }));
		expect(screen.queryByLabelText("Magnified icon size")).toBeNull();
		const bar = screen.getByRole("switch", {
			name: "Show layouts while dragging",
		}) as HTMLInputElement;
		const offer = screen.getByRole("switch", {
			name: "Offer other windows for the free places",
		}) as HTMLInputElement;
		expect(bar.disabled).toBe(false);
		// The old switches are gone.
		expect(screen.queryByLabelText("Snap distance")).toBeNull();
		expect(screen.queryByRole("switch", { name: /quarters/ })).toBeNull();
		await user.click(offer);
		expect(
			JSON.parse(localStorage.getItem(WINDOW_OPTIONS_KEY) ?? "null"),
		).toEqual({ bar: true, offer: false });
		await user.click(screen.getByRole("switch", { name: "Snap windows" }));
		expect(bar.disabled).toBe(true);
		expect(offer.disabled).toBe(true);
		await waitFor(() =>
			expect(api.desktop.prefs.set.mutate).toHaveBeenCalled(),
		);
		expect(lastSet().dock.magnification.enabled).toBe(false);
		expect(lastSet().snapping.enabled).toBe(false);
	});

	it("picks a preset wallpaper", async () => {
		const user = userEvent.setup();
		renderPage();
		await screen.findByRole("region", { name: "Start" });
		await user.click(screen.getByRole("radio", { name: "Dusk" }));
		await waitFor(() =>
			expect(api.desktop.prefs.set.mutate).toHaveBeenCalled(),
		);
		expect(lastSet().wallpaper).toEqual({ kind: "preset", id: "dusk" });
	});

	describe("own picture", () => {
		const pick = async (file: File) => {
			const input = (await screen.findByTestId(
				"wallpaper-file",
			)) as HTMLInputElement;
			await userEvent.setup().upload(input, file);
		};

		it("is shrunk and re-encoded in the browser, uploaded, then saved as the wallpaper", async () => {
			const encoded = new Blob(["webp"], { type: "image/webp" });
			wallpaper.encode.mockResolvedValue(encoded);
			wallpaper.upload.mockResolvedValue(HASH);
			renderPage();
			const original = new File(["jpeg bytes"], "holiday.jpg", {
				type: "image/jpeg",
			});
			await pick(original);
			await waitFor(() =>
				expect(api.desktop.prefs.set.mutate).toHaveBeenCalled(),
			);
			expect(wallpaper.encode).toHaveBeenCalledWith(original);
			// the server gets the re-encoded blob, never the original
			expect(wallpaper.upload).toHaveBeenCalledWith(encoded);
			expect(lastSet().wallpaper).toEqual({ kind: "custom", hash: HASH });
			expect(
				await screen.findByRole("button", { name: "Replace picture" }),
			).toBeTruthy();
			expect(radio("Your picture").checked).toBe(true);
		});

		it("a picture the browser cannot encode is reported and nothing is saved", async () => {
			wallpaper.encode.mockRejectedValue(
				new Error("This browser cannot convert pictures."),
			);
			renderPage();
			await pick(new File(["x"], "a.png", { type: "image/png" }));
			expect(
				await screen.findByText("This browser cannot convert pictures."),
			).toBeTruthy();
			expect(wallpaper.upload).not.toHaveBeenCalled();
			expect(api.desktop.prefs.set.mutate).not.toHaveBeenCalled();
		});

		it("a refusal by the server is reported and the wallpaper stays", async () => {
			wallpaper.encode.mockResolvedValue(
				new Blob(["w"], { type: "image/webp" }),
			);
			wallpaper.upload.mockRejectedValue(
				new Error("That picture is too large"),
			);
			renderPage();
			await pick(new File(["x"], "a.png", { type: "image/png" }));
			expect(await screen.findByText("That picture is too large")).toBeTruthy();
			expect(api.desktop.prefs.set.mutate).not.toHaveBeenCalled();
		});

		it("removing it goes back to the neod wallpaper", async () => {
			const user = userEvent.setup();
			api.desktop.prefs.get.query.mockResolvedValue(
				prefs({ wallpaper: { kind: "custom", hash: HASH } }),
			);
			renderPage();
			await user.click(
				await screen.findByRole("button", { name: "Remove picture" }),
			);
			await waitFor(() =>
				expect(api.desktop.prefs.set.mutate).toHaveBeenCalled(),
			);
			expect(lastSet().wallpaper).toEqual({ kind: "preset", id: "neo" });
		});
	});

	it("a refused save is shown and the server's value is read again", async () => {
		const user = userEvent.setup();
		api.desktop.prefs.set.mutate.mockRejectedValue(
			new Error("Upload the wallpaper first"),
		);
		renderPage();
		await screen.findByRole("region", { name: "Start" });
		const reads = api.desktop.prefs.get.query.mock.calls.length;
		await user.click(screen.getByRole("radio", { name: "Teal" }));
		expect(await screen.findByText("That change was not saved")).toBeTruthy();
		expect(screen.getByText("Upload the wallpaper first")).toBeTruthy();
		await waitFor(() =>
			expect(api.desktop.prefs.get.query.mock.calls.length).toBeGreaterThan(
				reads,
			),
		);
	});

	it("Reset desktop asks first, then resets on the server", async () => {
		const user = userEvent.setup();
		api.desktop.prefs.get.query.mockResolvedValue(prefs({ accent: "pink" }));
		renderPage();
		await user.click(
			await screen.findByRole("button", { name: "Reset desktop" }),
		);
		expect(api.desktop.prefs.reset.mutate).not.toHaveBeenCalled();
		const dialog = await screen.findByRole("dialog");
		await user.click(
			within(dialog).getByRole("button", { name: "Reset desktop" }),
		);
		await waitFor(() =>
			expect(api.desktop.prefs.reset.mutate).toHaveBeenCalled(),
		);
		await waitFor(() => expect(radio("neod blue").checked).toBe(true));
	});

	describe("Reset layout", () => {
		it("without a window manager (the phone) forgets the stored window layout", async () => {
			const user = userEvent.setup();
			localStorage.setItem(LAYOUT_KEY, '{"v":1,"windows":[]}');
			renderPage();
			await user.click(
				await screen.findByRole("button", { name: "Reset layout" }),
			);
			expect(localStorage.getItem(LAYOUT_KEY)).toBeNull();
			expect(await screen.findByText("Window layout reset")).toBeTruthy();
			// the preferences are untouched
			expect(api.desktop.prefs.reset.mutate).not.toHaveBeenCalled();
		});

		it("in the desktop closes every window, keeps the pins and opens Settings again", async () => {
			const user = userEvent.setup();
			const controller = testController({ pins: ["a", "b"] });
			controller.open({
				app: "notes",
				key: "notes",
				title: "Notes",
				size: { w: 300, h: 200 },
			} as never);
			controller.open({
				app: "settings",
				key: "settings",
				title: "Settings",
				size: { w: 300, h: 200 },
			} as never);
			expect(Object.keys(controller.store.getState().windows)).toHaveLength(2);
			const open = vi.fn(() => null);
			renderPage((page) => (
				<DesktopProvider controller={controller}>
					<OpenHrefProvider value={open}>{page}</OpenHrefProvider>
				</DesktopProvider>
			));
			await user.click(
				await screen.findByRole("button", { name: "Reset layout" }),
			);
			expect(Object.keys(controller.store.getState().windows)).toEqual([]);
			expect(controller.pins.get()).toEqual(["a", "b"]);
			expect(open).toHaveBeenCalledWith("/settings/appearance");
		});
	});

	it("says so when the preferences cannot be loaded", async () => {
		api.desktop.prefs.get.query.mockRejectedValue(
			new Error("Service unavailable"),
		);
		renderPage();
		expect(
			await screen.findByText("Could not load the desktop settings"),
		).toBeTruthy();
		expect(screen.queryByRole("region", { name: "Start" })).toBeNull();
		// not a skeleton for ever: the theme (kept in this browser) still works, and Try again asks the server again
		expect(document.querySelector(".skel")).toBeNull();
		expect(screen.getByRole("group", { name: "Theme" })).toBeTruthy();
	});

	it("asks again when Try again is pressed, and shows the page once the server answers", async () => {
		const user = userEvent.setup();
		api.desktop.prefs.get.query
			.mockRejectedValueOnce(new Error("Service unavailable"))
			.mockResolvedValue(prefs());
		renderPage();
		await screen.findByText("Could not load the desktop settings");
		await user.click(screen.getByRole("button", { name: "Try again" }));
		expect(await screen.findByRole("region", { name: "Start" })).toBeTruthy();
		expect(
			screen.queryByText("Could not load the desktop settings"),
		).toBeNull();
	});

	// The server's desktop API refuses every call without the feature (and logs it as an error); a typed URL still leads here.
	it("without the desktop feature says it is switched off and asks the server for nothing", async () => {
		api.features.list.query.mockResolvedValue(["home", "settings"]);
		api.desktop.prefs.get.query.mockRejectedValue(
			new Error("This feature is not enabled"),
		);
		renderPage();
		expect(await screen.findByText("Desktop is switched off")).toBeTruthy();
		await act(async () => {});
		expect(api.desktop.prefs.get.query).not.toHaveBeenCalled();
		expect(
			screen.queryByText("Could not load the desktop settings"),
		).toBeNull();
		expect(screen.queryByRole("region", { name: "Start" })).toBeNull();
	});

	it("has no accessibility violations", async () => {
		const { container } = renderPage();
		await screen.findByRole("region", { name: "Start" });
		await act(async () => {});
		expect((await axe(container)).violations).toEqual([]);
	});
});

describe("Settings > Appearance & Dock", () => {
	const THEME_KEY = "neo-theme";
	beforeEach(() => {
		localStorage.removeItem(THEME_KEY);
		localStorage.removeItem(PREFS_KEY);
		document.documentElement.removeAttribute("data-theme");
	});
	const phoneDock = () =>
		within(screen.getByRole("region", { name: "Phone dock" }));
	const pressed = (group: ReturnType<typeof within>, name: string) =>
		group.getByRole("button", { name }).getAttribute("aria-pressed");

	it("is titled Appearance & Dock at the same address", async () => {
		renderPage();
		await screen.findByRole("region", { name: "Start" });
		expect(
			screen.getByRole("heading", { level: 1, name: "Appearance & Dock" }),
		).toBeTruthy();
	});

	describe("Theme", () => {
		it("follows the system until the owner picks Light or Dark, and Auto gives that back", async () => {
			const user = userEvent.setup();
			renderPage();
			const appearance = within(
				await screen.findByRole("region", { name: "Appearance" }),
			);
			const group = within(appearance.getByRole("group", { name: "Theme" }));
			expect(pressed(group, "Auto")).toBe("true");
			await user.click(group.getByRole("button", { name: "Light" }));
			expect(pressed(group, "Light")).toBe("true");
			expect(localStorage.getItem(THEME_KEY)).toBe("light");
			expect(document.documentElement.dataset.theme).toBe("light");
			await user.click(group.getByRole("button", { name: "Dark" }));
			expect(localStorage.getItem(THEME_KEY)).toBe("dark");
			await user.click(group.getByRole("button", { name: "Auto" }));
			expect(localStorage.getItem(THEME_KEY)).toBe("auto");
			expect(pressed(group, "Auto")).toBe("true");
		});
	});

	describe("Phone dock", () => {
		it("lists the pinned apps; Auto shows how many slots it makes of this screen", async () => {
			vi.stubGlobal("innerWidth", 390);
			api.desktop.prefs.get.query.mockResolvedValue(
				prefs({
					phoneDock: {
						pins: ["builtin:assistant", "builtin:docker"],
						slots: "auto",
					},
				}),
			);
			renderPage();
			await screen.findByRole("region", { name: "Phone dock" });
			const dock = phoneDock();
			expect(dock.getByText("Assistant")).toBeTruthy();
			expect(dock.getByText("Docker")).toBeTruthy();
			expect(dock.getAllByRole("button", { name: /^Unpin / })).toHaveLength(2);
			const slots = dock.getByLabelText("Dock slots") as HTMLSelectElement;
			expect(slots.value).toBe("auto");
			// 390 px: 4 slots beside All apps
			expect(
				within(slots).getByRole("option", { name: "Auto (4)" }),
			).toBeTruthy();
			vi.unstubAllGlobals();
		});

		it("says how many apps can be pinned: one slot less than there are", async () => {
			api.desktop.prefs.get.query.mockResolvedValue(
				prefs({ phoneDock: { pins: [], slots: 6 } }),
			);
			renderPage();
			await screen.findByRole("region", { name: "Phone dock" });
			expect(
				phoneDock().getByText(/At most 5 apps can be pinned/),
			).toBeTruthy();
			expect(phoneDock().getByText(/No apps are pinned/)).toBeTruthy();
		});

		it("saves a fixed number of slots and Auto again", async () => {
			const user = userEvent.setup();
			renderPage();
			await screen.findByRole("region", { name: "Phone dock" });
			await user.selectOptions(phoneDock().getByLabelText("Dock slots"), "7");
			await waitFor(() =>
				expect(api.desktop.prefs.set.mutate).toHaveBeenCalledTimes(1),
			);
			expect(lastSet().phoneDock).toEqual({
				pins: ["builtin:assistant"],
				slots: 7,
			});
			expect(
				phoneDock().getByText(/At most 6 apps can be pinned/),
			).toBeTruthy();
			await user.selectOptions(
				phoneDock().getByLabelText("Dock slots"),
				"auto",
			);
			await waitFor(() =>
				expect(api.desktop.prefs.set.mutate).toHaveBeenCalledTimes(2),
			);
			expect(lastSet().phoneDock.slots).toBe("auto");
		});

		it("offers 3 to 10 slots", async () => {
			renderPage();
			await screen.findByRole("region", { name: "Phone dock" });
			const select = phoneDock().getByLabelText("Dock slots");
			expect(
				within(select)
					.getAllByRole("option")
					.map((o) => (o as HTMLOptionElement).value),
			).toEqual(["auto", "3", "4", "5", "6", "7", "8", "9", "10"]);
		});

		it("Unpin takes an app off the dock and saves the pins", async () => {
			const user = userEvent.setup();
			api.desktop.prefs.get.query.mockResolvedValue(
				prefs({
					phoneDock: {
						pins: ["builtin:assistant", "builtin:docker"],
						slots: 6,
					},
				}),
			);
			renderPage();
			await screen.findByRole("region", { name: "Phone dock" });
			await user.click(
				phoneDock().getByRole("button", { name: "Unpin Docker" }),
			);
			await waitFor(() =>
				expect(api.desktop.prefs.set.mutate).toHaveBeenCalledTimes(1),
			);
			expect(lastSet().phoneDock).toEqual({
				pins: ["builtin:assistant"],
				slots: 6,
			});
			expect(phoneDock().queryByText("Docker")).toBeNull();
		});

		it("with fewer slots than pins keeps the extra pins stored and names the ones that are hidden", async () => {
			const user = userEvent.setup();
			api.desktop.prefs.get.query.mockResolvedValue(
				prefs({
					phoneDock: {
						pins: [
							"builtin:assistant",
							"builtin:docker",
							"builtin:machines",
							"builtin:terminal",
						],
						slots: 4,
					},
				}),
			);
			renderPage();
			await screen.findByRole("region", { name: "Phone dock" });
			// 4 slots show 3 pins; Terminal waits
			expect(phoneDock().getByText(/Hidden at 4 slots: Terminal/)).toBeTruthy();
			expect(phoneDock().getByText(/They stay pinned/)).toBeTruthy();
			await user.selectOptions(phoneDock().getByLabelText("Dock slots"), "3");
			await waitFor(() =>
				expect(api.desktop.prefs.set.mutate).toHaveBeenCalled(),
			);
			// the pins are all still stored
			expect(lastSet().phoneDock.pins).toHaveLength(4);
			expect(
				phoneDock().getByText(/Hidden at 3 slots: Machines, Terminal/),
			).toBeTruthy();
		});

		it("a pin that is hidden by the slot count can be unpinned too, and the others stay (G2 A2 M-2)", async () => {
			const user = userEvent.setup();
			api.desktop.prefs.get.query.mockResolvedValue(
				prefs({
					phoneDock: {
						pins: [
							"builtin:assistant",
							"builtin:docker",
							"builtin:machines",
							"builtin:terminal",
						],
						slots: 4,
					},
				}),
			);
			renderPage();
			await screen.findByRole("region", { name: "Phone dock" });
			await user.click(
				phoneDock().getByRole("button", { name: "Unpin Terminal" }),
			);
			await waitFor(() =>
				expect(api.desktop.prefs.set.mutate).toHaveBeenCalledTimes(1),
			);
			expect(lastSet().phoneDock).toEqual({
				pins: ["builtin:assistant", "builtin:docker", "builtin:machines"],
				slots: 4,
			});
		});
	});

	describe("without the desktop feature", () => {
		beforeEach(() => {
			api.features.list.query.mockResolvedValue(["home", "settings"]);
			api.desktop.prefs.get.query.mockRejectedValue(
				new Error("This feature is not enabled"),
			);
		});

		it("keeps the theme and the phone dock, says they are saved on this device only, and asks the server for nothing", async () => {
			renderPage();
			await screen.findByText("Desktop is switched off");
			expect(screen.getByText("Saved on this device only")).toBeTruthy();
			expect(screen.getByRole("group", { name: "Theme" })).toBeTruthy();
			expect(phoneDock().getByLabelText("Dock slots")).toBeTruthy();
			await act(async () => {});
			expect(api.desktop.prefs.get.query).not.toHaveBeenCalled();
		});

		it("saves the slots and the pins to this browser's mirror, not to the server", async () => {
			const user = userEvent.setup();
			localStorage.setItem(
				PREFS_KEY,
				JSON.stringify({
					...DEFAULT_DESKTOP_PREFS,
					phoneDock: {
						pins: ["builtin:assistant", "builtin:docker"],
						slots: "auto",
					},
				}),
			);
			renderPage();
			await screen.findByText("Saved on this device only");
			expect(phoneDock().getByText("Docker")).toBeTruthy();
			await user.selectOptions(phoneDock().getByLabelText("Dock slots"), "8");
			await user.click(
				phoneDock().getByRole("button", { name: "Unpin Docker" }),
			);
			const stored = JSON.parse(localStorage.getItem(PREFS_KEY) ?? "{}");
			expect(stored.phoneDock).toEqual({
				pins: ["builtin:assistant"],
				slots: 8,
			});
			await act(async () => {});
			expect(api.desktop.prefs.set.mutate).not.toHaveBeenCalled();
			expect(api.desktop.prefs.get.query).not.toHaveBeenCalled();
		});
	});
});
