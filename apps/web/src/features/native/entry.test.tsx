import { type DesktopPrefs, defaultDesktopPrefs } from "@neo/shared";
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { mockViewport } from "@/test/media";
import { renderApp } from "@/test/render-app";
import { RECENTS_KEY } from "./recents";

// The entry to the native shell (native UI spec 4.3, after the removal of the classic layout): every page address opens its
// page in the shell, `/` and `/desktop` open the start app, the address bar follows the app in front, an unknown address says
// so. The shells themselves are tested in features/desktop and features/native.

const mocks = vi.hoisted(() => ({
	me: vi.fn(),
	features: vi.fn(),
	hostInfo: vi.fn(),
	prefsGet: vi.fn(),
	prefsSet: vi.fn(),
	appsList: vi.fn(),
	sourcesList: vi.fn(),
}));

vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		auth: { me: { query: mocks.me } },
		features: { list: { query: mocks.features } },
		host: { info: { query: mocks.hostInfo } },
		metrics: {
			live: { subscribe: vi.fn(() => ({ unsubscribe: vi.fn() })) },
			history: { query: vi.fn().mockResolvedValue([]) },
		},
		attention: {
			list: { query: vi.fn().mockResolvedValue([]) },
			watch: { subscribe: vi.fn(() => ({ unsubscribe: vi.fn() })) },
		},
		terminal: { events: { subscribe: () => ({ unsubscribe: () => {} }) } },
		drop: {
			me: { mutate: () => Promise.resolve({ id: "d1", name: "Mac" }) },
			watch: { subscribe: () => ({ unsubscribe: () => {} }) },
		},
		desktop: {
			prefs: {
				get: { query: mocks.prefsGet },
				set: { mutate: mocks.prefsSet },
			},
			apps: { list: { query: mocks.appsList } },
			sources: { list: { query: mocks.sourcesList } },
		},
	},
}));

// A window's page is tested in WindowRouterHost.test.tsx; here the window only has to exist.
vi.mock("@/features/desktop/RouterWindow", () => ({
	default: ({ href }: { href: string }) => <p>page at {href}</p>,
}));

// The phone shell is tested in PhoneShell.test.tsx; here only what the entry hands it, and what it does with the address.
vi.mock("@/features/native/PhoneShell", () => ({
	default: ({
		initialOpen,
		onLocationChange,
		prefsKnown,
		serverPrefs,
		children,
	}: {
		initialOpen: string | null;
		onLocationChange?: (href: string) => void;
		prefsKnown?: boolean;
		serverPrefs?: DesktopPrefs;
		children?: React.ReactNode;
	}) => (
		<div
			data-testid="phone-shell"
			data-open={initialOpen ?? ""}
			data-known={String(prefsKnown)}
			data-start={serverPrefs?.startApp ?? ""}
		>
			<button type="button" onClick={() => onLocationChange?.("/docker")}>
				phone moves to docker
			</button>
			{children}
		</div>
	),
}));

// The "Continue ...?" push toast was mounted per Terminal page in the classic layout; the shells mount it once.
vi.mock("@/features/terminal/TakeoverToast", () => ({
	TakeoverToast: () => <p data-testid="takeover-toast" />,
}));

const FEATURES = [
	"home",
	"machines",
	"docker",
	"terminal",
	"settings",
	"desktop",
];

beforeEach(() => {
	for (const mock of Object.values(mocks)) mock.mockReset();
	localStorage.clear();
	mocks.me.mockResolvedValue({ csrfToken: "csrf" });
	mocks.features.mockResolvedValue(FEATURES);
	mocks.hostInfo.mockResolvedValue({
		hostname: "neo-host",
		os: "Debian 13",
		timeZone: "UTC",
	});
	mocks.prefsGet.mockResolvedValue(defaultDesktopPrefs());
	mocks.prefsSet.mockImplementation(async (next: unknown) => next);
	mocks.appsList.mockResolvedValue([]);
	mocks.sourcesList.mockResolvedValue({
		publicNames: [],
		direct: [],
		candidates: [],
	});
	mockViewport(true);
});

const dock = () => screen.findByRole("toolbar", { name: "Dock" });
const pathOf = (router: ReturnType<typeof renderApp>) =>
	router.state.location.pathname;

describe("a page address opens its page in the shell (desktop)", () => {
	it("/docker/immich/logs opens Docker at that screen, and the address stays", async () => {
		const router = renderApp("/docker/immich/logs");
		const win = await screen.findByRole("region", { name: /Docker|immich/ });
		expect(
			await within(win).findByText("page at /docker/immich/logs"),
		).toBeTruthy();
		await waitFor(() => expect(pathOf(router)).toBe("/docker/immich/logs"));
	});

	it("keeps the search of the address (a page's own settings)", async () => {
		const router = renderApp("/home?range=24h");
		expect(await screen.findByText("page at /home?range=24h")).toBeTruthy();
		await waitFor(() =>
			expect(router.state.location.href).toBe("/home?range=24h"),
		);
	});

	it("opens the page and nothing else: another app of the host is not opened", async () => {
		renderApp("/machines/web01/console");
		await screen.findByText("page at /machines/web01/console");
		expect(screen.getAllByRole("region")).toHaveLength(1);
	});
});

describe("/ and /desktop open the start app", () => {
	it("/ opens the Overview, and the address bar says /home", async () => {
		const router = renderApp("/");
		expect(await screen.findByText("page at /home")).toBeTruthy();
		await waitFor(() => expect(pathOf(router)).toBe("/home"));
	});

	it("with Open at start on the last app, / opens the app used last", async () => {
		localStorage.setItem(RECENTS_KEY, JSON.stringify(["builtin:docker"]));
		mocks.prefsGet.mockResolvedValue({
			...defaultDesktopPrefs(),
			startApp: "last",
		});
		const router = renderApp("/");
		expect(await screen.findByText("page at /docker")).toBeTruthy();
		await waitFor(() => expect(pathOf(router)).toBe("/docker"));
	});

	it("/desktop is an alias of /", async () => {
		const router = renderApp("/desktop");
		expect(await screen.findByText("page at /home")).toBeTruthy();
		await waitFor(() => expect(pathOf(router)).toBe("/home"));
	});

	// G7 M-8: matchPage ignores a trailing slash (/machines/ opens Machines), so /desktop/ is the start app too.
	it("/desktop/ (a trailing slash) is the alias too", async () => {
		const router = renderApp("/desktop/");
		expect(await screen.findByText("page at /home")).toBeTruthy();
		expect(screen.queryByText("This page does not exist.")).toBeNull();
		await waitFor(() => expect(pathOf(router)).toBe("/home"));
	});

	it("/desktop/?open=/machines goes to /machines", async () => {
		const router = renderApp("/desktop/?open=/machines");
		expect(await screen.findByText("page at /machines")).toBeTruthy();
		expect(screen.queryByText("This page does not exist.")).toBeNull();
		await waitFor(() => expect(router.state.location.href).toBe("/machines"));
	});

	it("/desktop?open=/machines goes to /machines", async () => {
		const router = renderApp("/desktop?open=/machines");
		expect(await screen.findByText("page at /machines")).toBeTruthy();
		await waitFor(() => expect(router.state.location.href).toBe("/machines"));
	});

	it("/desktop?open= a page with a search keeps the search", async () => {
		const router = renderApp(
			`/desktop?open=${encodeURIComponent("/home?range=24h")}`,
		);
		expect(await screen.findByText("page at /home?range=24h")).toBeTruthy();
		await waitFor(() =>
			expect(router.state.location.href).toBe("/home?range=24h"),
		);
	});

	it("an ?open= that is not a page is ignored, and the start app opens", async () => {
		const router = renderApp("/desktop?open=https://evil.example/");
		expect(await screen.findByText("page at /home")).toBeTruthy();
		expect(screen.queryByText(/evil/)).toBeNull();
		await waitFor(() => expect(pathOf(router)).toBe("/home"));
	});

	it("a protocol-relative ?open= (//machines/x) is ignored", async () => {
		renderApp("/desktop?open=%2F%2Fmachines%2Fweb01");
		expect(await screen.findByText("page at /home")).toBeTruthy();
		expect(screen.queryByText("page at //machines/web01")).toBeNull();
	});

	it("an ?open= of an app this host does not have is ignored", async () => {
		mocks.features.mockResolvedValue(["home", "machines", "desktop"]);
		renderApp("/desktop?open=/docker/blog");
		expect(await screen.findByText("page at /home")).toBeTruthy();
		expect(screen.queryByText("page at /docker/blog")).toBeNull();
	});
});

describe("the address bar follows the app in front", () => {
	it("switching apps changes the path, and every app keeps its own screen", async () => {
		const user = userEvent.setup();
		const router = renderApp("/home");
		await screen.findByText("page at /home");
		await user.click(
			within(await dock()).getByRole("button", { name: "Machines" }),
		);
		await waitFor(() => expect(pathOf(router)).toBe("/machines"));
		await user.click(
			within(await dock()).getByRole("button", { name: "Docker" }),
		);
		await waitFor(() => expect(pathOf(router)).toBe("/docker"));
		// Back to the first window: its page is in the address bar again.
		await user.click(await screen.findByRole("button", { name: /Overview/ }));
		await waitFor(() => expect(pathOf(router)).toBe("/home"));
	});

	it("does not add a history entry per screen: the address is replaced", async () => {
		const user = userEvent.setup();
		const router = renderApp("/home");
		await screen.findByText("page at /home");
		const before = router.history.length;
		await user.click(
			within(await dock()).getByRole("button", { name: "Machines" }),
		);
		await waitFor(() => expect(pathOf(router)).toBe("/machines"));
		expect(router.history.length).toBe(before);
	});
});

describe("an address that is no page", () => {
	it("says so in the shell, which is on the start app behind the card", async () => {
		const router = renderApp("/no/such/page");
		const card = await screen.findByRole("alert");
		expect(within(card).getByText("This page does not exist.")).toBeTruthy();
		expect(await screen.findByText("page at /home")).toBeTruthy();
		await waitFor(() => expect(pathOf(router)).toBe("/home"));
	});

	it("the card closes", async () => {
		const user = userEvent.setup();
		renderApp("/no/such/page");
		const card = await screen.findByRole("alert");
		await user.click(within(card).getByRole("button", { name: "Close" }));
		expect(screen.queryByRole("alert")).toBeNull();
	});

	it("a page of neod does not show it", async () => {
		renderApp("/machines");
		await screen.findByText("page at /machines");
		expect(screen.queryByText("This page does not exist.")).toBeNull();
	});
});

describe("a page of an app this host has switched off", () => {
	beforeEach(() =>
		mocks.features.mockResolvedValue(["home", "machines", "desktop"]),
	);

	it("says that the app is switched off in a toast, and the shell is on the start app, with no sheet over it (P-49)", async () => {
		const router = renderApp("/docker/blog");
		const toast = await screen.findByRole("alert");
		expect(within(toast).getByText("Docker is switched off")).toBeTruthy();
		expect(document.querySelector(".shell-gone")).toBeNull();
		expect(await screen.findByText("page at /home")).toBeTruthy();
		await waitFor(() => expect(pathOf(router)).toBe("/home"));
	});

	it("says it on the phone too", async () => {
		mockViewport(false);
		renderApp("/docker");
		const toast = await screen.findByRole("alert");
		expect(within(toast).getByText("Docker is switched off")).toBeTruthy();
	});

	it("says nothing for a page of an app the host has", async () => {
		renderApp("/machines");
		await screen.findByText("page at /machines");
		expect(screen.queryByRole("alert")).toBeNull();
	});
});

describe("the takeover toast", () => {
	it("is mounted once by the desktop shell when the host has the terminal, and not without it", async () => {
		renderApp("/home");
		await screen.findByText("page at /home");
		expect(screen.getAllByTestId("takeover-toast")).toHaveLength(1);
		cleanup();
		mocks.features.mockResolvedValue(["home", "desktop"]);
		renderApp("/home");
		await screen.findByText("page at /home");
		expect(screen.queryByTestId("takeover-toast")).toBeNull();
	});

	it("is mounted once by the phone shell", async () => {
		mockViewport(false);
		renderApp("/home");
		await screen.findByTestId("phone-shell");
		expect(screen.getAllByTestId("takeover-toast")).toHaveLength(1);
	});
});

describe("on a phone", () => {
	beforeEach(() => mockViewport(false));

	it("a page address is the phone shell's deep link, and the shell is told the owner's start app", async () => {
		renderApp("/docker/immich/logs");
		const shell = () => screen.getByTestId("phone-shell");
		await screen.findByTestId("phone-shell");
		expect(shell().getAttribute("data-open")).toBe("/docker/immich/logs");
		await waitFor(() =>
			expect(shell().getAttribute("data-known")).toBe("true"),
		);
		await waitFor(() =>
			expect(shell().getAttribute("data-start")).toBe("home"),
		);
	});

	it("/ and /desktop are no deep link", async () => {
		renderApp("/");
		expect(
			(await screen.findByTestId("phone-shell")).getAttribute("data-open"),
		).toBe("");
	});

	it("/desktop?open=/machines is /machines", async () => {
		renderApp("/desktop?open=/machines");
		expect(
			(await screen.findByTestId("phone-shell")).getAttribute("data-open"),
		).toBe("/machines");
	});

	it("the front app's page goes into the address bar", async () => {
		const user = userEvent.setup();
		const router = renderApp("/home");
		await user.click(
			await screen.findByRole("button", { name: "phone moves to docker" }),
		);
		await waitFor(() => expect(pathOf(router)).toBe("/docker"));
	});

	it("an unknown address says so on the phone too", async () => {
		renderApp("/no/such/page");
		const card = await screen.findByRole("alert");
		expect(within(card).getByText("This page does not exist.")).toBeTruthy();
	});
});

describe("the sign-in gate", () => {
	it("a page address without a session leads to /login", async () => {
		mocks.me.mockResolvedValue(null);
		const router = renderApp("/docker");
		await waitFor(() => expect(pathOf(router)).toBe("/login"));
	});

	it("without the desktop feature the shell still opens the page, and nothing asks the server's desktop API", async () => {
		mocks.features.mockResolvedValue(["home", "machines"]);
		renderApp("/machines");
		expect(await screen.findByText("page at /machines")).toBeTruthy();
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(mocks.prefsGet).not.toHaveBeenCalled();
		expect(mocks.prefsSet).not.toHaveBeenCalled();
		expect(mocks.appsList).not.toHaveBeenCalled();
		expect(mocks.sourcesList).not.toHaveBeenCalled();
	});

	it("without the desktop feature / still opens the start app (it does not wait for the server's preferences)", async () => {
		mocks.features.mockResolvedValue(["home", "machines"]);
		renderApp("/");
		expect(await screen.findByText("page at /home")).toBeTruthy();
	});
});
