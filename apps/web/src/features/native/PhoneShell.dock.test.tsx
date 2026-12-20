import {
	type AppRef,
	type AttentionItem,
	type DesktopPrefs,
	defaultDesktopPrefs,
	type ServiceApp,
} from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	fireEvent,
	render,
	screen,
	waitFor,
	within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "@/components/ui/toast";
import { appsFor } from "@/features/desktop/builtin-apps";
import { PREFS_KEY } from "@/features/desktop/prefs";
import { ThemeProvider } from "@/lib/theme";
import type { FeatureId } from "@/lib/trpc";
import { mockViewport } from "@/test/media";
import PhoneShell from "./PhoneShell";
import { RECENTS_KEY } from "./recents";

const mocks = vi.hoisted(() => ({ features: vi.fn(), services: vi.fn() }));

vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		features: { list: { query: mocks.features } },
		desktop: { services: { list: { query: mocks.services } } },
	},
}));
vi.mock("@/features/home/HomePage", () => ({
	HomePage: () => <p>overview page</p>,
}));
vi.mock("@/features/machines/MachinesPage", () => ({
	MachinesPage: () => <p>machines list</p>,
}));
vi.mock("@/features/notes/NotesPage", () => ({
	NotesPage: () => <p>notes page</p>,
}));
vi.mock("@/features/assistant/AssistantPage", () => ({
	AssistantPage: () => <p>assistant page</p>,
}));

const FEATURES: FeatureId[] = [
	"home",
	"machines",
	"docker",
	"terminal",
	"settings",
	"notes",
	"assistant",
];

function renderShell(
	options: {
		features?: FeatureId[];
		serverPrefs?: DesktopPrefs;
		onPrefsChange?: (next: DesktopPrefs) => void;
		onLogout?: () => void;
		services?: readonly ServiceApp[];
		attention?: readonly AttentionItem[];
	} = {},
) {
	const queryClient = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	return render(
		<QueryClientProvider client={queryClient}>
			<ThemeProvider>
				<ToastProvider>
					<PhoneShell
						apps={appsFor(options.features ?? FEATURES)}
						initialOpen={null}
						serverPrefs={options.serverPrefs}
						onPrefsChange={options.onPrefsChange}
						onLogout={options.onLogout}
						attention={options.attention}
						services={options.services ?? []}
					/>
				</ToastProvider>
			</ThemeProvider>
		</QueryClientProvider>,
	);
}

const dock = () => screen.findByRole("navigation", { name: "Dock" });
const labels = async () =>
	within(await dock())
		.getAllByRole("button")
		.map((b) => b.textContent);

beforeEach(() => {
	localStorage.clear();
	mocks.features.mockReset().mockResolvedValue(FEATURES);
	mocks.services.mockReset().mockResolvedValue([]);
	mockViewport(false);
	vi.stubGlobal("innerWidth", 390);
});
afterEach(() => {
	vi.unstubAllGlobals();
	localStorage.clear();
});

describe("PhoneShell: the dock", () => {
	it("with the assistant: Assistant pinned, Machines, Docker, Terminal, then All apps (4 slots at 390 px)", async () => {
		renderShell();
		expect(await labels()).toEqual([
			"Assistant",
			"Machines",
			"Docker",
			"Terminal",
			"All apps",
		]);
		expect(
			within(await dock()).getByRole("button", { name: "Assistant" }).dataset
				.pinned,
		).toBe("true");
	});

	it("without the assistant: Machines, Docker, Terminal, Overview", async () => {
		renderShell({ features: FEATURES.filter((f) => f !== "assistant") });
		expect(await labels()).toEqual([
			"Machines",
			"Docker",
			"Terminal",
			"Overview",
			"All apps",
		]);
	});

	it("an app opened from All apps takes the first recent slot", async () => {
		const user = userEvent.setup();
		renderShell();
		await user.click(
			within(await dock()).getByRole("button", { name: "All apps" }),
		);
		await user.click(await screen.findByRole("button", { name: "Notes" }));
		expect(await screen.findByText("notes page")).toBeTruthy();
		expect(await labels()).toEqual([
			"Assistant",
			"Notes",
			"Machines",
			"Docker",
			"All apps",
		]);
	});

	it("tapping the app in front pops it to its root", async () => {
		const user = userEvent.setup();
		renderShell();
		await screen.findByText("overview page");
		// The Overview is in front; Machines opened through the dock keeps its stack when another app is in between.
		await user.click(
			within(await dock()).getByRole("button", { name: "Machines" }),
		);
		expect(await screen.findByText("machines list")).toBeTruthy();
		// the front app shows its marker, a second tap on it does not close or reload it
		await user.click(
			within(await dock()).getByRole("button", { name: "Machines" }),
		);
		expect(screen.getByText("machines list")).toBeTruthy();
	});

	it("a long press pins an app and the pin is saved with the preferences", async () => {
		const onPrefsChange = vi.fn();
		renderShell({ onPrefsChange });
		fireEvent.contextMenu(
			within(await dock()).getByRole("button", { name: "Docker" }),
		);
		await userEvent.click(
			within(await screen.findByRole("dialog")).getByText("Pin to Dock"),
		);
		expect(onPrefsChange).toHaveBeenCalledOnce();
		expect(onPrefsChange.mock.calls[0]?.[0].phoneDock.pins).toEqual([
			"builtin:assistant",
			"builtin:docker",
		]);
		// and the local mirror, which the shell reads before the server has answered
		const mirror = JSON.parse(localStorage.getItem(PREFS_KEY) ?? "{}");
		expect(mirror.phoneDock.pins).toEqual([
			"builtin:assistant",
			"builtin:docker",
		]);
		await waitFor(async () =>
			expect(
				within(await dock()).getByRole("button", { name: "Docker" }).dataset
					.pinned,
			).toBe("true"),
		);
	});

	it("with 4 slots the 4th pin shows the limit toast", async () => {
		const prefs = defaultDesktopPrefs();
		prefs.phoneDock.pins = [
			"builtin:assistant",
			"builtin:machines",
			"builtin:docker",
		] as AppRef[];
		const onPrefsChange = vi.fn();
		renderShell({ serverPrefs: prefs, onPrefsChange });
		fireEvent.contextMenu(
			within(await dock()).getByRole("button", { name: "Terminal" }),
		);
		await userEvent.click(
			within(await screen.findByRole("dialog")).getByText("Pin to Dock"),
		);
		expect(
			await screen.findByText(/At most 3 apps can be pinned/),
		).toBeTruthy();
		expect(onPrefsChange).not.toHaveBeenCalled();
	});

	it("Edit Dock from the library closes the library and shows the dock's edit mode, Done leaves", async () => {
		const user = userEvent.setup();
		renderShell();
		await user.click(
			within(await dock()).getByRole("button", { name: "All apps" }),
		);
		await user.click(await screen.findByRole("button", { name: "Edit Dock" }));
		expect(
			await screen.findByText(/Tap an app to pin or unpin it/),
		).toBeTruthy();
		expect(screen.queryByRole("searchbox", { name: "Search apps" })).toBeNull();
		await user.click(
			within(await dock()).getByRole("button", { name: "Done" }),
		);
		expect(screen.queryByText(/Tap an app to pin or unpin it/)).toBeNull();
	});

	it("a stored slot count of 6 shows 6 slots", async () => {
		const prefs = defaultDesktopPrefs();
		prefs.phoneDock.slots = 6;
		renderShell({ serverPrefs: prefs });
		expect((await labels()).length).toBe(7);
	});

	it("auto follows the width: 600 px shows 5 slots", async () => {
		vi.stubGlobal("innerWidth", 600);
		renderShell();
		expect((await labels()).length).toBe(6);
	});

	it("with Open at start on the last app, the app used last starts again, and the dock marks the app in front", async () => {
		localStorage.setItem(RECENTS_KEY, JSON.stringify(["builtin:machines"]));
		renderShell({
			serverPrefs: { ...defaultDesktopPrefs(), startApp: "last" },
		});
		expect(await screen.findByText("machines list")).toBeTruthy();
		expect(
			within(await dock())
				.getByRole("button", { name: "Machines" })
				.getAttribute("aria-current"),
		).toBe("page");
	});
});

describe("PhoneShell: attention in the dock (P-41)", () => {
	const items: AttentionItem[] = [
		{
			id: "paused-ioerror:web01",
			level: "error",
			title: "web01 paused",
			detail: "",
			href: "/machines/web01",
		},
		{
			id: "pool-below-reserve",
			level: "warn",
			title: "Pool below its reserve",
			detail: "",
			href: "/disk/reserve",
		},
	];

	it("badges the Machines icon with its own item and the Overview with all of them", async () => {
		localStorage.setItem(
			RECENTS_KEY,
			JSON.stringify(["builtin:machines", "builtin:home"]),
		);
		renderShell({ attention: items });
		const bar = await dock();
		await waitFor(() =>
			expect(
				within(bar)
					.getByRole("button", { name: /^Overview/ })
					.querySelector(".nx-dock-badge")
					?.getAttribute("data-count"),
			).toBe("2"),
		);
		expect(
			within(bar)
				.getByRole("button", { name: /^Machines/ })
				.querySelector(".nx-dock-badge")
				?.getAttribute("data-count"),
		).toBe("1");
	});

	it("shows no badge when nothing needs attention", async () => {
		renderShell({ attention: [] });
		await screen.findByText("overview page");
		expect((await dock()).querySelector(".nx-dock-badge")).toBeNull();
	});
});

describe("PhoneShell: the account section of All apps (P-97)", () => {
	it("has the theme, About neod and a destructive Log out", async () => {
		const user = userEvent.setup();
		renderShell({ onLogout: () => {} });
		await user.click(
			within(await dock()).getByRole("button", { name: "All apps" }),
		);
		const account = await screen.findByRole("region", { name: "Account" });
		expect(within(account).getByRole("group", { name: "Theme" })).toBeTruthy();
		expect(
			within(account).getByRole("button", { name: /About neo/ }),
		).toBeTruthy();
		expect(
			within(account)
				.getByRole("button", { name: /Log out/ })
				.classList.contains("is-danger"),
		).toBe(true);
	});

	it("has the theme and About even without a way to log out", async () => {
		const user = userEvent.setup();
		renderShell();
		await user.click(
			within(await dock()).getByRole("button", { name: "All apps" }),
		);
		const account = await screen.findByRole("region", { name: "Account" });
		expect(
			within(account).queryByRole("button", { name: /Log out/ }),
		).toBeNull();
		expect(
			within(account).getByRole("button", { name: /About neo/ }),
		).toBeTruthy();
	});
});

describe("PhoneShell: the account rows of the library", () => {
	it("has no Classic view row: there is no classic layout to switch to any more", async () => {
		const user = userEvent.setup();
		localStorage.setItem(RECENTS_KEY, JSON.stringify(["builtin:machines"]));
		renderShell({
			onLogout: () => {},
			serverPrefs: { ...defaultDesktopPrefs(), startApp: "last" },
		});
		await screen.findByText("machines list");
		await user.click(
			within(await dock()).getByRole("button", { name: "All apps" }),
		);
		await screen.findByRole("button", { name: "Log out" });
		expect(screen.queryByRole("button", { name: "Classic view" })).toBeNull();
	});

	it("Log out asks first", async () => {
		const user = userEvent.setup();
		const onLogout = vi.fn();
		renderShell({ onLogout });
		await user.click(
			within(await dock()).getByRole("button", { name: "All apps" }),
		);
		await user.click(await screen.findByRole("button", { name: "Log out" }));
		expect(onLogout).not.toHaveBeenCalled();
		await user.click(
			within(await screen.findByRole("dialog")).getByRole("button", {
				name: "Log out",
			}),
		);
		expect(onLogout).toHaveBeenCalledOnce();
	});

	it("without a way to log out the library has no Log out row", async () => {
		const user = userEvent.setup();
		renderShell();
		await user.click(
			within(await dock()).getByRole("button", { name: "All apps" }),
		);
		await screen.findByRole("searchbox", { name: "Search apps" });
		expect(screen.queryByRole("button", { name: "Log out" })).toBeNull();
		expect(screen.queryByRole("button", { name: "Classic view" })).toBeNull();
	});
});
