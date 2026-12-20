import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { TRPCClientError } from "@trpc/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "@/components/ui/toast";
import { type AppHost, AppHostContext } from "@/features/native/app-host";
import {
	ScreenChromeProvider,
	useScreenState,
} from "@/features/native/ScreenChrome";
import { getCsrfToken, meQueryKey, setCsrfToken } from "@/lib/session";
import { useShellEvent } from "@/lib/shell-events";
import { ThemeProvider } from "@/lib/theme";
import type { FeatureId } from "@/lib/trpc";
import { DevicePage } from "./DevicePage";

const api = vi.hoisted(() => ({
	features: { list: { query: vi.fn() } },
	health: { get: { query: vi.fn() } },
	host: { info: { query: vi.fn() } },
	auth: { logout: { mutate: vi.fn() } },
}));
vi.mock("@/lib/trpc", () => ({ trpcClient: api }));

const host = (kind: "window" | "phone"): AppHost => ({
	kind,
	app: "settings",
	wide: kind === "window",
	visible: true,
	setImmersive: vi.fn(),
	setBadge: vi.fn(),
	back: vi.fn(),
});

const shortcuts = vi.fn();
function ShortcutsListener() {
	useShellEvent("shortcuts", shortcuts);
	return null;
}
function Declared() {
	return <p data-testid="declared">{useScreenState()?.options.title}</p>;
}

function renderPage(
	options: { host?: AppHost | null; features?: FeatureId[] } = {},
) {
	api.features.list.query.mockResolvedValue(
		options.features ?? ["home", "settings", "terminal"],
	);
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
	});
	client.setQueryData(meQueryKey, { user: "owner" });
	const page = (
		<ScreenChromeProvider>
			<ShortcutsListener />
			<DevicePage />
			<Declared />
		</ScreenChromeProvider>
	);
	const view = render(
		<QueryClientProvider client={client}>
			<ThemeProvider>
				<ToastProvider>
					{options.host ? (
						<AppHostContext.Provider value={options.host}>
							{page}
						</AppHostContext.Provider>
					) : (
						page
					)}
				</ToastProvider>
			</ThemeProvider>
		</QueryClientProvider>,
	);
	return { ...view, client };
}

beforeEach(() => {
	vi.resetAllMocks();
	localStorage.removeItem("neo-theme");
	api.health.get.query.mockResolvedValue({ version: "0.9.1" });
	api.host.info.query.mockResolvedValue({
		hostname: "neo-host",
		os: "Debian 13",
	});
	api.auth.logout.mutate.mockResolvedValue({ ok: true });
});

describe("Settings > This device", () => {
	it("leaves the theme to Appearance & Dock and the version to System > About", async () => {
		renderPage({ host: host("window") });
		await screen.findByText("Install on iPhone");
		expect(screen.queryByRole("group", { name: "Theme" })).toBeNull();
		expect(screen.queryByText("0.9.1")).toBeNull();
		expect(screen.queryByText("Version")).toBeNull();
	});

	it("declares its title to the phone's bar, and heads the page with it in a window whose bar says Settings", async () => {
		const phone = renderPage({ host: host("phone") });
		await screen.findByText("Install on iPhone");
		expect(screen.getByTestId("declared").textContent).toBe("This device");
		expect(screen.queryByRole("heading", { level: 1 })).toBeNull();
		phone.unmount();
		renderPage({ host: host("window") });
		await screen.findByText("Install on iPhone");
		expect(screen.getByTestId("declared").textContent).toBe("Settings");
		expect(
			screen.getByRole("heading", { level: 1, name: "This device" }),
		).toBeTruthy();
	});

	it("tells how to install neod on an iPhone", async () => {
		renderPage({ host: host("phone") });
		const steps = within(
			await screen.findByRole("region", { name: "Install on iPhone" }),
		);
		const items = steps.getAllByRole("listitem").map((li) => li.textContent);
		expect(items).toHaveLength(4);
		expect(items[0]).toMatch(/Share/);
		expect(items[1]).toMatch(/Add to Home Screen/);
		expect(items[2]).toMatch(/Home Screen/);
		expect(items[3]).toMatch(/Sign in once/);
	});

	describe("Keyboard shortcuts", () => {
		it("asks the shell to show them on a desktop", async () => {
			const user = userEvent.setup();
			renderPage({ host: host("window") });
			await user.click(
				await screen.findByRole("button", { name: "Keyboard shortcuts" }),
			);
			expect(shortcuts).toHaveBeenCalledTimes(1);
		});

		it("is not offered on a phone", async () => {
			renderPage({ host: host("phone") });
			await screen.findByText("Install on iPhone");
			expect(
				screen.queryByRole("button", { name: "Keyboard shortcuts" }),
			).toBeNull();
		});

		it("is not offered where the classic footer has it", async () => {
			renderPage({ host: null });
			await screen.findByText("Install on iPhone");
			expect(
				screen.queryByRole("button", { name: "Keyboard shortcuts" }),
			).toBeNull();
		});
	});

	describe("Log out", () => {
		it("asks first, with the terminal sentence while the terminal is on, and does nothing on Cancel", async () => {
			const user = userEvent.setup();
			renderPage({ host: host("phone") });
			await user.click(await screen.findByRole("button", { name: "Log out" }));
			const dialog = within(
				await screen.findByRole("dialog", { name: "Log out of neod?" }),
			);
			expect(
				dialog.getByText(
					"You will need to sign in again on this device. Terminal sessions keep running on the host.",
				),
			).toBeTruthy();
			await user.click(dialog.getByRole("button", { name: "Cancel" }));
			expect(api.auth.logout.mutate).not.toHaveBeenCalled();
		});

		it("leaves the terminal sentence out when the terminal is off", async () => {
			const user = userEvent.setup();
			renderPage({ host: host("phone"), features: ["home", "settings"] });
			await user.click(await screen.findByRole("button", { name: "Log out" }));
			expect(
				await screen.findByText(
					"You will need to sign in again on this device.",
				),
			).toBeTruthy();
		});

		it("logs out once confirmed: the mutation, no CSRF token and no signed-in user", async () => {
			const user = userEvent.setup();
			setCsrfToken("token");
			const { client } = renderPage({ host: host("phone") });
			await user.click(await screen.findByRole("button", { name: "Log out" }));
			const dialog = within(
				await screen.findByRole("dialog", { name: "Log out of neod?" }),
			);
			await user.click(dialog.getByRole("button", { name: "Log out" }));
			await waitFor(() =>
				expect(api.auth.logout.mutate).toHaveBeenCalledTimes(1),
			);
			await waitFor(() => expect(getCsrfToken()).toBeNull());
			expect(client.getQueryData(meQueryKey)).toBeNull();
			await act(async () => {});
		});

		it("keeps the session and says so in the dialog when the server cannot be reached", async () => {
			const user = userEvent.setup();
			setCsrfToken("token");
			api.auth.logout.mutate.mockRejectedValue(new Error("offline"));
			const { client } = renderPage({ host: host("phone") });
			await user.click(await screen.findByRole("button", { name: "Log out" }));
			const dialog = within(await screen.findByRole("dialog"));
			await user.click(dialog.getByRole("button", { name: "Log out" }));
			await waitFor(() =>
				expect(api.auth.logout.mutate).toHaveBeenCalledTimes(1),
			);
			expect(await screen.findByRole("alert")).toBeTruthy();
			expect(screen.getByRole("dialog")).toBeTruthy();
			expect(getCsrfToken()).toBe("token");
			expect(client.getQueryData(meQueryKey)).toEqual({ user: "owner" });
		});

		it("forgets the session when the server says there is none left", async () => {
			const user = userEvent.setup();
			setCsrfToken("token");
			api.auth.logout.mutate.mockRejectedValue(
				new TRPCClientError("no session", {
					result: {
						error: {
							message: "no session",
							code: -32001,
							data: { neoCode: "UNAUTHENTICATED" },
						},
					},
				} as never),
			);
			const { client } = renderPage({ host: host("phone") });
			await user.click(await screen.findByRole("button", { name: "Log out" }));
			const dialog = within(await screen.findByRole("dialog"));
			await user.click(dialog.getByRole("button", { name: "Log out" }));
			await waitFor(() => expect(getCsrfToken()).toBeNull());
			expect(client.getQueryData(meQueryKey)).toBeNull();
			await act(async () => {});
		});
	});
});
