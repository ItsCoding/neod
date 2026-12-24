import type { ServiceApp } from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
	address as signInAddress,
	list as signInList,
} from "@/features/app-access/fixtures";
import { ConfirmProvider } from "@/features/auth/ConfirmDialog";
import { OpenServiceProvider } from "@/lib/open-service";
import { confirmRequiredError, trpcError } from "@/test/errors";
import { DesktopAccess, OpenInDesktop } from "./DesktopAccess";

const mocks = vi.hoisted(() => ({
	features: vi.fn(),
	list: vi.fn(),
	setAuth: vi.fn(),
	confirm: vi.fn(),
	totp: vi.fn(),
	signIn: vi.fn(),
}));
vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		features: { list: { query: mocks.features } },
		totp: { status: { query: mocks.totp } },
		auth: { confirm: { mutate: mocks.confirm } },
		network: { gateway: { route: { list: { query: mocks.signIn } } } },
		desktop: {
			services: {
				list: { query: mocks.list },
				setAuth: { mutate: mocks.setAuth },
			},
		},
	},
}));

const route = (auth: ServiceApp["auth"]): ServiceApp => ({
	routeId: "aaaaaaaaaaaa",
	label: "wiki",
	title: "wiki",
	origin: "https://wiki.lab.example.test",
	owner: { kind: "stack", name: "wiki" },
	auth,
	frame: "unknown",
	checkedAt: null,
});
/** The route the components address: one name of the owner, never the owner as a whole. */
const ROUTE = "aaaaaaaaaaaa";

/** What the server stores, as the list reports it. */
let stored: ServiceApp["auth"];

function renderAccess(
	ui = <DesktopAccess routeId={ROUTE} scope="internal address" />,
) {
	const queryClient = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	return render(
		<QueryClientProvider client={queryClient}>
			<ConfirmProvider>{ui}</ConfirmProvider>
		</QueryClientProvider>,
	);
}
const toggle = () =>
	screen.findByRole("switch", { name: "Only through the neod desktop" });

beforeEach(() => {
	stored = "none";
	mocks.features
		.mockReset()
		.mockResolvedValue(["desktop", "desktop.services", "gateway", "docker"]);
	mocks.list.mockReset().mockImplementation(async () => [route(stored)]);
	mocks.setAuth.mockReset().mockImplementation(async ({ auth }) => {
		stored = auth;
		return { ok: true };
	});
	mocks.totp.mockReset().mockResolvedValue({ enabled: false });
	mocks.confirm.mockReset().mockResolvedValue({ csrfToken: "c" });
});

describe("DesktopAccess", () => {
	it("shows an address that asks for sign-in with neod as protected, and changes nothing of it", async () => {
		stored = "login";
		renderAccess();
		const control = (await screen.findByRole("switch", {
			name: "Sign in with neod",
		})) as HTMLInputElement;
		expect(control.checked).toBe(true);
		expect(control.disabled).toBe(true);
		expect(screen.getByText(/asks for sign-in with neod/)).toBeTruthy();
		expect(
			screen.queryByRole("switch", { name: "Only through the neod desktop" }),
		).toBeNull();
		// as in a browser: a disabled switch takes no click
		await userEvent.setup().click(control);
		expect(mocks.setAuth).not.toHaveBeenCalled();
	});

	it("with app-login: badges instead of the switch, also without the desktop services", async () => {
		mocks.features.mockResolvedValue(["app-login", "gateway", "docker"]);
		mocks.signIn.mockResolvedValue(
			signInList(signInAddress({ auth: "neo", policy: null })),
		);
		renderAccess();
		expect(
			await screen.findByRole("button", { name: "Only in the neod desktop" }),
		).toBeTruthy();
		expect(screen.queryByRole("switch")).toBeNull();
		expect(mocks.list).not.toHaveBeenCalled();
		expect(mocks.setAuth).not.toHaveBeenCalled();
	});

	it("is absent where the desktop services are off or the owner has no route", async () => {
		mocks.features.mockResolvedValue(["docker"]);
		const { container, unmount } = renderAccess();
		await vi.waitFor(() => expect(mocks.features).toHaveBeenCalled());
		expect(container.querySelector(".svc-access")).toBeNull();
		expect(mocks.list).not.toHaveBeenCalled();
		unmount();

		mocks.features.mockResolvedValue([
			"desktop",
			"desktop.services",
			"gateway",
		]);
		mocks.list.mockResolvedValue([]);
		const second = renderAccess();
		await vi.waitFor(() => expect(mocks.list).toHaveBeenCalled());
		expect(second.container.querySelector(".svc-access")).toBeNull();
	});

	it("switching on sets auth to neod and says what it covers (the internal name only)", async () => {
		renderAccess();
		const sw = (await toggle()) as HTMLInputElement;
		expect(sw.checked).toBe(false);
		expect(
			screen.getByText(
				/covers the internal address only: a Cloudflare public hostname or a direct port/,
			),
		).toBeTruthy();
		fireEvent.click(sw);
		await vi.waitFor(() =>
			expect(mocks.setAuth).toHaveBeenCalledWith({
				routeId: "aaaaaaaaaaaa",
				auth: "neo",
			}),
		);
		await vi.waitFor(async () =>
			expect(((await toggle()) as HTMLInputElement).checked).toBe(true),
		);
		expect(screen.queryByRole("alert")).toBeNull();
	});

	it("switching off needs the recent login: the confirm dialog opens and the change runs again after it", async () => {
		stored = "neo";
		mocks.setAuth.mockReset().mockImplementation(async ({ auth }) => {
			if (!mocks.confirm.mock.calls.length) throw confirmRequiredError();
			stored = auth;
			return { ok: true };
		});
		renderAccess();
		fireEvent.click(await toggle());
		const dialog = await screen.findByRole("dialog", {
			name: "Confirm it's you",
		});
		fireEvent.change(screen.getByLabelText("Password"), {
			target: { value: "pw" },
		});
		fireEvent.click(
			screen.getByRole("button", { name: /Confirm|Continue|Sign in/ }),
		);
		await vi.waitFor(() => expect(mocks.setAuth).toHaveBeenCalledTimes(2));
		// `widen`: the server may open the app beside an address that asks for sign-in, after this password
		expect(mocks.setAuth).toHaveBeenLastCalledWith({
			routeId: "aaaaaaaaaaaa",
			auth: "none",
			widen: true,
		});
		await vi.waitFor(() => expect(dialog.isConnected).toBe(false));
		await vi.waitFor(async () =>
			expect(((await toggle()) as HTMLInputElement).checked).toBe(false),
		);
	});

	it("cancelling the confirm dialog leaves it desktop-only and says so plainly", async () => {
		stored = "neo";
		mocks.setAuth.mockReset().mockRejectedValue(confirmRequiredError());
		renderAccess();
		fireEvent.click(await toggle());
		await screen.findByRole("dialog", { name: "Confirm it's you" });
		fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
		await screen.findByText(/It stays desktop-only until you do/);
		expect(mocks.setAuth).toHaveBeenCalledTimes(1);
		expect(((await toggle()) as HTMLInputElement).checked).toBe(true);
	});

	it("a switch Caddy did not take stays on, warns that the app is still open, and Apply again retries", async () => {
		mocks.setAuth.mockReset().mockImplementationOnce(async ({ auth }) => {
			stored = auth;
			throw trpcError(
				"Saved, but the gateway could not apply it yet, so the app is still open",
				"UNAVAILABLE",
			);
		});
		renderAccess();
		fireEvent.click(await toggle());
		await screen.findByText(/the app is still open/);
		expect(screen.getByText("Not applied yet")).toBeTruthy();
		await vi.waitFor(async () =>
			expect(((await toggle()) as HTMLInputElement).checked).toBe(true),
		);
		mocks.setAuth.mockImplementation(async () => ({ ok: true }));
		fireEvent.click(screen.getByRole("button", { name: "Apply again" }));
		await vi.waitFor(() => expect(mocks.setAuth).toHaveBeenCalledTimes(2));
		expect(mocks.setAuth).toHaveBeenLastCalledWith({
			routeId: "aaaaaaaaaaaa",
			auth: "neo",
		});
		await vi.waitFor(() =>
			expect(screen.queryByText("Not applied yet")).toBeNull(),
		);
	});

	it("any other failure shows the server's words as an error and no retry button", async () => {
		mocks.setAuth.mockReset().mockRejectedValue(new Error("No such app"));
		renderAccess();
		fireEvent.click(await toggle());
		await screen.findByText("No such app");
		expect(screen.getByText("Not changed")).toBeTruthy();
		expect(screen.queryByRole("button", { name: "Apply again" })).toBeNull();
	});
});

describe("OpenInDesktop", () => {
	it("opens the route's window through the shell's opener, and hides without an opener", async () => {
		const opener = vi.fn();
		const { unmount } = renderAccess(
			<OpenServiceProvider value={opener}>
				<OpenInDesktop routeId={ROUTE} />
			</OpenServiceProvider>,
		);
		fireEvent.click(
			await screen.findByRole("button", { name: "Open in desktop" }),
		);
		expect(opener).toHaveBeenCalledWith("aaaaaaaaaaaa");
		unmount();

		// the classic view on a phone-sized screen has no desktop to open
		mocks.features.mockResolvedValue(["gateway"]);
		const none = renderAccess(<OpenInDesktop routeId={ROUTE} />);
		await vi.waitFor(() => expect(mocks.features).toHaveBeenCalled());
		expect(none.container.querySelector("button")).toBeNull();
	});
});
