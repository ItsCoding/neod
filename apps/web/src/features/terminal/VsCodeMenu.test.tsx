import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";
import { ToastProvider } from "@/components/ui/toast";
import { ConfirmProvider } from "@/features/auth/ConfirmDialog";
import { OpenServiceProvider } from "@/lib/open-service";
import { VsCodeMenu } from "./VsCodeMenu";
import { instance, ROUTE, status } from "./vscode-fixtures";

const mocks = vi.hoisted(() => ({
	features: vi.fn(),
	status: vi.fn(),
	folder: vi.fn(),
	start: vi.fn(),
	stop: vi.fn(),
	open: vi.fn(),
	services: vi.fn(),
	serviceUrl: vi.fn(),
}));

vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		features: { list: { query: mocks.features } },
		vscode: {
			status: { query: mocks.status },
			folder: { query: mocks.folder },
			start: { mutate: mocks.start },
			stop: { mutate: mocks.stop },
			open: { mutate: mocks.open },
		},
		desktop: { services: { list: { query: mocks.services } } },
	},
}));
vi.mock("@/features/desktop/service-tab", () => ({
	serviceUrl: mocks.serviceUrl,
}));

const SESSION = "11111111-1111-4111-8111-111111111111";
const running = () =>
	status({
		instance: instance({ state: "running", routeId: ROUTE, label: "code-neo" }),
	});
const service = {
	routeId: ROUTE,
	auth: "neo",
	origin: "https://code-neo.test",
	owner: { kind: "vscode", name: "VS Code (This host)" },
};

/** `role` here is the terminal role (controller or mirror), not an ARIA role. */
const BASE: Parameters<typeof VsCodeMenu>[0] = {
	sessionId: SESSION,
	role: "controller",
	live: true,
};

function mount(
	props: Partial<Parameters<typeof VsCodeMenu>[0]> = {},
	shellOpen: ((routeId: string, path?: string) => void) | null = null,
) {
	const queryClient = new QueryClient({
		defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
	});
	return render(
		<QueryClientProvider client={queryClient}>
			<ToastProvider>
				<ConfirmProvider>
					<OpenServiceProvider value={shellOpen}>
						<VsCodeMenu {...BASE} {...props} />
					</OpenServiceProvider>
				</ConfirmProvider>
			</ToastProvider>
		</QueryClientProvider>,
	);
}

const button = () =>
	screen.getByRole("button", { name: "Open in VS Code" }) as HTMLButtonElement;
const isDisabled = (el: HTMLElement) =>
	(el as HTMLButtonElement).disabled ||
	el.getAttribute("aria-disabled") === "true";

/** Opens the menu once the feature list and the machine have loaded (before that the button is disabled). */
const openMenu = async () => {
	const user = userEvent.setup();
	await waitFor(() => expect(button().disabled).toBe(false));
	await waitFor(() => expect(mocks.status).toHaveBeenCalled());
	await user.click(button());
	return user;
};

/** A menu item, once the machine lookup has settled it (it is disabled with "Looking up the machine…" before). */
const entry = async (name: string | RegExp, enabled = true) => {
	const el = await screen.findByRole("menuitem", { name });
	await waitFor(() => expect(isDisabled(el)).toBe(!enabled));
	return el;
};

const IN_NEO = /In neod \(web\)/;
const COMPUTER = "On this computer (VS Code)";

beforeEach(() => {
	mocks.features.mockResolvedValue(["terminal", "vscode"]);
	mocks.status.mockResolvedValue(status());
	mocks.folder.mockResolvedValue({ folder: "/home/user/src" });
	mocks.services.mockResolvedValue([service]);
	mocks.serviceUrl.mockResolvedValue("https://code-neo.test/enter?ticket=1");
});
afterEach(() => {
	cleanup();
	vi.clearAllMocks();
	vi.unstubAllGlobals();
});

describe("VsCodeMenu", () => {
	it("is disabled with the way to switch it on while the feature is off", async () => {
		mocks.features.mockResolvedValue(["terminal"]);
		const { container } = mount();
		await waitFor(() => expect(mocks.features).toHaveBeenCalled());
		expect(button().disabled).toBe(true);
		await waitFor(() =>
			expect(container.textContent).toContain("NEO_FEATURES"),
		);
		expect(mocks.status).not.toHaveBeenCalled();
		expect((await axe(container)).violations).toEqual([]);
	});

	it("renders nothing for the phone header while the feature is off", async () => {
		mocks.features.mockResolvedValue(["terminal"]);
		const { container } = mount({ iconOnly: true, hideWhenOff: true });
		await waitFor(() => expect(mocks.features).toHaveBeenCalled());
		expect(container.querySelector("button")).toBeNull();
	});

	it("is disabled for a device that only watches the session", async () => {
		const { container } = mount({ role: "mirror" });
		await waitFor(() =>
			expect(container.textContent).toContain("only watches"),
		);
		expect(button().disabled).toBe(true);
	});

	it("is disabled while the session is not connected", async () => {
		const { container } = mount({ live: false });
		await waitFor(() =>
			expect(container.textContent).toContain("not connected"),
		);
		expect(button().disabled).toBe(true);
	});

	it("offers both entries, and no Stop while nothing runs", async () => {
		mount();
		await openMenu();
		await entry(IN_NEO);
		await entry(COMPUTER);
		expect(
			screen.queryByRole("menuitem", { name: "Stop VS Code server" }),
		).toBeNull();
		expect((await axe(await screen.findByRole("menu"))).violations).toEqual([]);
	});

	it("says why the in-neo entry is disabled, under it", async () => {
		mocks.status.mockResolvedValue(
			status({ inNeo: { ok: false, reason: "The VM is not running." } }),
		);
		mount();
		await openMenu();
		await entry(IN_NEO, false);
		expect(await screen.findByText("The VM is not running.")).toBeTruthy();
		await entry(COMPUTER);
	});

	it("shows Stop while a server runs, and stops it", async () => {
		mocks.status.mockResolvedValue(running());
		mocks.stop.mockResolvedValue(status());
		mount();
		const user = await openMenu();
		expect(await screen.findByText("running")).toBeTruthy();
		await user.click(await entry("Stop VS Code server"));
		await waitFor(() =>
			expect(mocks.stop).toHaveBeenCalledWith({
				sessionId: SESSION,
				device: expect.stringMatching(/^[0-9a-f-]{36}$/),
			}),
		);
		expect(await screen.findByText("VS Code server stopped")).toBeTruthy();
	});

	it("starts the server and opens it in a desktop window with the folder path", async () => {
		const shellOpen = vi.fn();
		mocks.start.mockResolvedValue(running());
		mocks.open.mockResolvedValue({
			routeId: ROUTE,
			path: "/?folder=%2Fhome%2Fuser%2Fsrc",
		});
		mount({}, shellOpen);
		const user = await openMenu();
		await user.click(await entry(IN_NEO));
		await waitFor(() =>
			expect(shellOpen).toHaveBeenCalledWith(
				ROUTE,
				"/?folder=%2Fhome%2Fuser%2Fsrc",
			),
		);
		expect(mocks.start).toHaveBeenCalledWith({
			sessionId: SESSION,
			device: expect.any(String),
		});
		expect(await screen.findByText("VS Code opened")).toBeTruthy();
	});

	it("follows an install, then opens", async () => {
		const shellOpen = vi.fn();
		mocks.start.mockResolvedValue(
			status({
				instance: instance({
					state: "installing",
					message: "Downloading VS Code server",
				}),
			}),
		);
		mocks.status.mockResolvedValue(running());
		mocks.open.mockResolvedValue({ routeId: ROUTE, path: "/" });
		mount({}, shellOpen);
		const user = await openMenu();
		await user.click(await entry(IN_NEO));
		expect(await screen.findByText("Downloading VS Code server")).toBeTruthy();
		await waitFor(() => expect(shellOpen).toHaveBeenCalledWith(ROUTE, "/"), {
			timeout: 4000,
		});
	});

	it("shows the machine's reason when the server fails to start", async () => {
		mocks.start.mockResolvedValue(
			status({
				instance: instance({
					state: "failed",
					message: "The download did not match its checksum.",
				}),
			}),
		);
		const shellOpen = vi.fn();
		mount({}, shellOpen);
		const user = await openMenu();
		await user.click(await entry(IN_NEO));
		expect(
			await screen.findByText("VS Code could not be started"),
		).toBeTruthy();
		expect(
			screen.getByText("The download did not match its checksum."),
		).toBeTruthy();
		expect(shellOpen).not.toHaveBeenCalled();
		expect(mocks.open).not.toHaveBeenCalled();
	});

	it("shows the sentence of a refused request", async () => {
		mocks.start.mockRejectedValue(
			new Error("Only the controller can do that."),
		);
		mount({}, vi.fn());
		const user = await openMenu();
		await user.click(await entry(IN_NEO));
		expect(await screen.findByText("VS Code could not be opened")).toBeTruthy();
		expect(screen.getByText("Only the controller can do that.")).toBeTruthy();
	});

	it("without a desktop window opens a tab that was reserved inside the click", async () => {
		const tab = { closed: false, opener: {}, location: { href: "" } };
		const open = vi.fn(() => tab);
		vi.stubGlobal("open", open);
		mocks.start.mockResolvedValue(running());
		mocks.open.mockResolvedValue({ routeId: ROUTE, path: "/?folder=%2Ftmp" });
		mount();
		const user = await openMenu();
		await user.click(await entry(IN_NEO));
		await waitFor(() =>
			expect(tab.location.href).toBe("https://code-neo.test/enter?ticket=1"),
		);
		expect(open).toHaveBeenCalledWith("about:blank", "_blank");
		expect(tab.opener).toBeNull();
		expect(mocks.serviceUrl).toHaveBeenCalledWith(
			{ ...service, ownerKind: "vscode" },
			"/?folder=%2Ftmp",
		);
	});

	it("offers one more click when the browser blocks the tab", async () => {
		const open = vi.fn().mockReturnValueOnce(null);
		vi.stubGlobal("open", open);
		mocks.start.mockResolvedValue(running());
		mocks.open.mockResolvedValue({ routeId: ROUTE, path: "/" });
		mount();
		const user = await openMenu();
		await user.click(await entry(IN_NEO));
		expect(await screen.findByText("VS Code is ready")).toBeTruthy();
		await user.click(screen.getByRole("button", { name: "Open" }));
		expect(open).toHaveBeenLastCalledWith(
			"https://code-neo.test/enter?ticket=1",
			"_blank",
			"noopener,noreferrer",
		);
	});

	it("says so when the desktop does not list the route", async () => {
		const tab = {
			closed: false,
			opener: {},
			location: { href: "" },
			close: vi.fn(),
		};
		vi.stubGlobal(
			"open",
			vi.fn(() => tab),
		);
		mocks.services.mockResolvedValue([]);
		mocks.start.mockResolvedValue(running());
		mocks.open.mockResolvedValue({ routeId: ROUTE, path: "/" });
		mount();
		const user = await openMenu();
		await user.click(await entry(IN_NEO));
		expect(
			await screen.findByText(
				"VS Code is running but the desktop does not list it",
			),
		).toBeTruthy();
		expect(tab.close).toHaveBeenCalled();
	});
});

describe("On this computer", () => {
	const input = async () =>
		(await screen.findByLabelText(
			"Address of the machine",
		)) as HTMLInputElement;

	it("builds the vscode-remote link from the user, the typed address and the folder; no server work", async () => {
		const { baseElement } = mount();
		const user = await openMenu();
		await user.click(await entry(COMPUTER));
		// jsdom's page host is "localhost", a name another computer cannot use: the address is asked for.
		const address = await input();
		expect(address.value).toBe("");
		expect(
			(screen.getByRole("button", { name: "Copy link" }) as HTMLButtonElement)
				.disabled,
		).toBe(true);
		await user.type(address, "neo.lab.example.test");
		const url =
			"vscode://vscode-remote/ssh-remote+user@neo.lab.example.test/home/user/src";
		expect(await screen.findByText(url)).toBeTruthy();
		expect(
			screen
				.getByRole("link", { name: "Open in VS Code" })
				.getAttribute("href"),
		).toBe(url);
		expect(mocks.start).not.toHaveBeenCalled();
		expect((await axe(baseElement)).violations).toEqual([]);
	});

	it("keeps an IPv6 address and escapes a folder with odd characters", async () => {
		mocks.folder.mockResolvedValue({ folder: "/home/user/my proj#1" });
		mocks.status.mockResolvedValue(
			status({
				target: "vm-1",
				machineLabel: "dev",
				ssh: { host: "fd00::5", port: 22 },
			}),
		);
		mount();
		const user = await openMenu();
		await user.click(await entry(COMPUTER));
		expect(
			await screen.findByText(
				"vscode://vscode-remote/ssh-remote+user@fd00::5/home/user/my%20proj%231",
			),
		).toBeTruthy();
	});

	it("writes the machine's ssh port into the link when it is not 22", async () => {
		mocks.status.mockResolvedValue(
			status({
				target: "vm-1",
				machineLabel: "dev",
				ssh: { host: "dev.lan", port: 2222 },
			}),
		);
		mount();
		const user = await openMenu();
		await user.click(await entry(COMPUTER));
		expect(
			await screen.findByText(
				"vscode://vscode-remote/ssh-remote+user@dev.lan:2222/home/user/src",
			),
		).toBeTruthy();
	});

	it("refuses a host that starts with a dash (ssh would take it for an option)", async () => {
		mocks.status.mockResolvedValue(
			status({
				target: "vm-1",
				machineLabel: "dev",
				ssh: { host: "dev.test", port: 22 },
			}),
		);
		mount();
		const user = await openMenu();
		await user.click(await entry(COMPUTER));
		const address = await input();
		await user.clear(address);
		await user.type(address, "-oProxyCommand=x");
		await waitFor(() =>
			expect(address.getAttribute("aria-invalid")).toBe("true"),
		);
		expect(screen.queryByRole("link", { name: "Open in VS Code" })).toBeNull();
	});

	it("refuses an address that is not a host name", async () => {
		mocks.status.mockResolvedValue(
			status({
				target: "vm-1",
				machineLabel: "dev",
				ssh: { host: "dev.test", port: 22 },
			}),
		);
		mount();
		const user = await openMenu();
		await user.click(await entry(COMPUTER));
		const address = await input();
		await user.clear(address);
		await user.type(address, "evil.test/../x");
		await waitFor(() =>
			expect(address.getAttribute("aria-invalid")).toBe("true"),
		);
		expect(
			(screen.getByRole("button", { name: "Copy link" }) as HTMLButtonElement)
				.disabled,
		).toBe(true);
		expect(screen.queryByRole("link", { name: "Open in VS Code" })).toBeNull();
	});
});
