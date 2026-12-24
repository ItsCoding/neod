import type { PublicHostname } from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	createMemoryHistory,
	createRootRoute,
	createRouter,
	RouterProvider,
} from "@tanstack/react-router";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";
import { ToastProvider } from "@/components/ui/toast";
import { ConfirmProvider } from "@/features/auth/ConfirmDialog";
import { publicHostname } from "@/features/docker/test-fixtures";
import { DEBIAN, detailOf } from "@/features/machines/test-fixtures";
import { gatewayStatus } from "@/features/settings/network/fixtures";
import { type OpenService, OpenServiceProvider } from "@/lib/open-service";
import { trpcError } from "@/test/errors";
import { mockViewport } from "@/test/media";
import { PublishingTab } from "./PublishingTab";

const mocks = vi.hoisted(() => ({
	features: vi.fn(),
	gateway: vi.fn(),
	webGet: vi.fn(),
	list: vi.fn(),
	add: vi.fn(),
	update: vi.fn(),
	remove: vi.fn(),
	takeOver: vi.fn(),
	test: vi.fn(),
	tunnel: vi.fn(),
	providers: vi.fn(),
	services: vi.fn(),
	setAuth: vi.fn(),
	confirm: vi.fn(),
	totp: vi.fn(),
}));

vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		features: { list: { query: mocks.features } },
		totp: { status: { query: mocks.totp } },
		auth: {
			confirm: { mutate: mocks.confirm },
			status: { query: async () => ({}) },
		},
		network: { gateway: { status: { query: mocks.gateway } } },
		desktop: {
			services: {
				list: { query: mocks.services },
				setAuth: { mutate: mocks.setAuth },
			},
		},
		cloudflare: {
			status: { query: mocks.tunnel },
			hostnames: { query: vi.fn().mockResolvedValue([]) },
			access: { providers: { query: mocks.providers } },
		},
		machines: {
			webAddress: { get: { query: mocks.webGet } },
			hostnames: {
				list: { query: mocks.list },
				add: { mutate: mocks.add },
				update: { mutate: mocks.update },
				remove: { mutate: mocks.remove },
				takeOver: { mutate: mocks.takeOver },
				test: { mutate: mocks.test },
			},
		},
	},
}));

/** The machine's first web address: its port and scheme are the defaults of a new public name. */
const SAVED = {
	slot: "aaaaaaaaaaaa",
	label: "ha",
	port: 8123,
	scheme: "http" as const,
	tlsInsecure: false,
	auth: "none" as const,
	ip: "10.0.0.41",
	url: "https://ha.lab.example.org",
	ipMismatch: null,
};

/** A machine's public name: it has its own target, pinned to the address the machine reported when it was saved. */
const machineName = (over: Partial<PublicHostname> = {}) =>
	publicHostname({
		hostname: "ha.example.org",
		id: "h-ha",
		stack: null,
		machine: "dev-debian-01",
		service: "",
		port: 8123,
		target: {
			host: "10.0.0.41",
			port: 8123,
			scheme: "http",
			tlsInsecure: false,
		},
		...over,
	});

/** A second web address of the machine: its own route (label, slot) and port. */
const SECOND = {
	slot: "bbbbbbbbbbbb",
	label: "dev-tls",
	port: 9000,
	scheme: "https" as const,
	tlsInsecure: false,
	auth: "none" as const,
	ip: "10.0.0.41",
	url: "https://dev-tls.lab.example.org",
	ipMismatch: null,
};

/**
 * The desktop's routes: the machine's two addresses (one route each, found by label), and a stack's route with another
 * label. A label names one route at the gateway, so the lookup must pick the route of the address's own label.
 */
const TWO_ROUTES = [
	{
		routeId: "aaaaaaaaaaaa",
		label: "ha",
		title: "dev-debian-01",
		origin: "https://ha.lab.example.org",
		owner: { kind: "machine", name: "dev-debian-01" },
		auth: "none",
		frame: "unknown",
		checkedAt: null,
	},
	{
		routeId: "bbbbbbbbbbbb",
		label: "dev-tls",
		title: "dev-debian-01",
		origin: "https://dev-tls.lab.example.org",
		owner: { kind: "machine", name: "dev-debian-01" },
		auth: "none",
		frame: "unknown",
		checkedAt: null,
	},
	{
		routeId: "cccccccccccc",
		label: "webapp",
		title: "webapp",
		origin: "https://webapp.lab.example.org",
		owner: { kind: "stack", name: "webapp" },
		auth: "none",
		frame: "unknown",
		checkedAt: null,
	},
];

/** The desktop features on, so the addresses get their desktop switch and "Open in desktop". */
const DESKTOP = [
	"machines",
	"gateway",
	"machines.web-address",
	"desktop",
	"desktop.services",
];

/** The web address rows of the Internal card, in the order the server lists them. */
const addressRows = () =>
	Array.from(document.querySelectorAll<HTMLElement>(".mch-webrow"));

const ALL = [
	"machines",
	"gateway",
	"machines.web-address",
	"docker",
	"docker.tunnel",
];

function renderTab(
	features: string[] = ALL,
	machine = detailOf(DEBIAN),
	openService: OpenService | null = null,
) {
	mocks.features.mockResolvedValue(features);
	const queryClient = new QueryClient({
		defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
	});
	const root = createRootRoute({
		component: () => (
			<ToastProvider>
				<OpenServiceProvider value={openService}>
					<main>
						<PublishingTab m={machine} />
					</main>
				</OpenServiceProvider>
			</ToastProvider>
		),
	});
	const router = createRouter({
		routeTree: root,
		history: createMemoryHistory({ initialEntries: ["/"] }),
	});
	render(
		<QueryClientProvider client={queryClient}>
			<ConfirmProvider>
				<RouterProvider router={router} />
			</ConfirmProvider>
		</QueryClientProvider>,
	);
}

beforeEach(() => {
	vi.clearAllMocks();
	mocks.gateway.mockResolvedValue(gatewayStatus());
	mocks.webGet.mockResolvedValue([SAVED]);
	mocks.list.mockResolvedValue([]);
	mocks.add.mockResolvedValue([]);
	mocks.update.mockResolvedValue([]);
	mocks.remove.mockResolvedValue([]);
	mocks.totp.mockResolvedValue({ enabled: false });
	mocks.confirm.mockResolvedValue({ csrfToken: "c" });
	mocks.takeOver.mockResolvedValue([]);
	mocks.test.mockResolvedValue({ ok: true, status: 200, ms: 90, error: null });
	mocks.services.mockResolvedValue([]);
	mocks.setAuth.mockResolvedValue({ ok: true });
	mocks.tunnel.mockResolvedValue({
		tunnel: {
			name: "neo",
			state: "healthy",
			connections: 4,
			version: "2025.1",
			id: "t",
			since: null,
		},
		zones: ["example.org"],
		access: {
			idps: {
				defaultIds: ["otp-id"],
				chosen: true,
				known: [{ id: "otp-id", name: "One-time PIN", type: "onetimepin" }],
				checkedAt: 1,
			},
		},
	});
	mocks.providers.mockResolvedValue({
		providers: [{ id: "otp-id", name: "One-time PIN", type: "onetimepin" }],
		checkedAt: 1,
	});
	mockViewport(true);
});

describe("machine PublishingTab", () => {
	it("shows the internal address card with its add button", async () => {
		renderTab();
		expect(await screen.findByText("Internal address")).toBeTruthy();
		expect(
			await screen.findByRole("button", { name: "Add web address" }),
		).toBeTruthy();
	});

	it("without a web address a public name can still be published, starting from port 8080 over http", async () => {
		mocks.webGet.mockResolvedValue([]);
		const user = userEvent.setup();
		renderTab();
		const add = await screen.findByRole("button", {
			name: "Publish via tunnel",
		});
		expect((add as HTMLButtonElement).disabled).toBe(false);
		await user.click(add);
		const dialog = await screen.findByRole("dialog");
		expect(
			(within(dialog).getByLabelText("Port") as HTMLInputElement).value,
		).toBe("8080");
		expect(
			(within(dialog).getByLabelText("The machine speaks") as HTMLSelectElement)
				.value,
		).toBe("http");
	});

	it("without a web address the leftover names are still listed and removable", async () => {
		const user = userEvent.setup();
		mocks.webGet.mockResolvedValue([]);
		mocks.list.mockResolvedValue([machineName({ enabled: false })]);
		renderTab();
		const table = await screen.findByRole("table");
		expect(within(table).getByText("ha.example.org")).toBeTruthy();
		await user.click(
			screen.getByRole("button", { name: "Actions for ha.example.org" }),
		);
		await user.click(
			await screen.findByRole("menuitem", { name: /Remove address/ }),
		);
		await user.click(
			await screen.findByRole("button", { name: "Remove address" }),
		);
		await waitFor(() =>
			expect(mocks.remove).toHaveBeenCalledWith({ id: "h-ha" }),
		);
	});

	it("with Docker on but Cloudflare publishing off it says publishing is off, not that Docker must be turned on", async () => {
		renderTab(["machines", "gateway", "machines.web-address", "docker"]);
		expect(
			await screen.findByText(
				/Cloudflare publishing is turned off on this neo/,
			),
		).toBeTruthy();
		expect(screen.queryByText(/turn Docker on/)).toBe(null);
		expect(mocks.list).not.toHaveBeenCalled();
	});

	it("without Cloudflare the public card links to Settings > Cloudflare", async () => {
		mocks.tunnel.mockResolvedValue({ tunnel: null, zones: [], access: null });
		renderTab();
		const link = await screen.findByRole("link", { name: /Set up Cloudflare/ });
		expect(link.getAttribute("href")).toBe("/settings/cloudflare");
		expect(screen.queryByRole("button", { name: "Publish via tunnel" })).toBe(
			null,
		);
	});

	it("without the docker.tunnel feature it explains and links, and asks Cloudflare nothing", async () => {
		renderTab(["machines", "gateway", "machines.web-address"]);
		const link = await screen.findByRole("link", { name: /Set up Cloudflare/ });
		expect(link.getAttribute("href")).toBe("/settings/cloudflare");
		expect(screen.getByText(/turn Docker on/)).toBeTruthy();
		expect(mocks.tunnel).not.toHaveBeenCalled();
		expect(mocks.list).not.toHaveBeenCalled();
	});

	it("explains plainly when the server says publishing is off", async () => {
		mocks.list.mockRejectedValue(
			trpcError("Public names need Cloudflare publishing", "UNAVAILABLE"),
		);
		renderTab();
		expect(
			await screen.findByText(/Public addresses are not available/),
		).toBeTruthy();
		expect(screen.queryByRole("button", { name: "Publish via tunnel" })).toBe(
			null,
		);
		await waitFor(() => expect(mocks.list).toHaveBeenCalledTimes(1));
	});

	it("add dialog posts label, zone, access and the target of the first web address", async () => {
		const user = userEvent.setup();
		renderTab();
		await user.click(
			await screen.findByRole("button", { name: "Publish via tunnel" }),
		);
		const dialog = await screen.findByRole("dialog");
		// the name has its own target: the pinned address, port and scheme; no service picker
		expect(within(dialog).getByText("10.0.0.41:8123 http")).toBeTruthy();
		expect(within(dialog).queryByLabelText("Service")).toBeNull();
		await waitFor(() =>
			expect(within(dialog).getByLabelText("Zone")).toBeTruthy(),
		);
		await user.clear(within(dialog).getByLabelText("Subdomain"));
		await user.type(within(dialog).getByLabelText("Subdomain"), "blog");
		await user.type(
			within(dialog).getByLabelText("E-mail address"),
			"me@example.org{Enter}",
		);
		const listCalls = mocks.list.mock.calls.length;
		await user.click(
			within(dialog).getByRole("button", { name: "Add address" }),
		);
		await waitFor(() => expect(mocks.add).toHaveBeenCalledTimes(1));
		expect(mocks.add).toHaveBeenCalledWith({
			machine: "dev-debian-01",
			label: "blog",
			zone: "example.org",
			access: { mode: "access", emails: ["me@example.org"] },
			target: { port: 8123, scheme: "http", tlsInsecure: false },
		});
		await waitFor(() =>
			expect(mocks.list.mock.calls.length).toBeGreaterThan(listCalls),
		);
	});

	it("access is Cloudflare Access by default and Public needs the confirm", async () => {
		const user = userEvent.setup();
		renderTab();
		await user.click(
			await screen.findByRole("button", { name: "Publish via tunnel" }),
		);
		const dialog = await screen.findByRole("dialog");
		const access = within(dialog).getByRole("radio", {
			name: /Cloudflare Access/,
		}) as HTMLInputElement;
		expect(access.checked).toBe(true);
		expect(within(dialog).queryByText("This name is open to everyone")).toBe(
			null,
		);
		await user.click(within(dialog).getByRole("radio", { name: /Public/ }));
		expect(
			await within(dialog).findByText("This name is open to everyone"),
		).toBeTruthy();
		await waitFor(() =>
			expect(within(dialog).getByLabelText("Zone")).toBeTruthy(),
		);
		await user.clear(within(dialog).getByLabelText("Subdomain"));
		await user.type(within(dialog).getByLabelText("Subdomain"), "open");
		await user.click(
			within(dialog).getByRole("button", { name: "Add address" }),
		);
		await waitFor(() => expect(mocks.add).toHaveBeenCalledTimes(1));
		expect(mocks.add.mock.calls[0]?.[0].access).toEqual({ mode: "public" });
	});

	it("lists the names with their own target, never service or port", async () => {
		mocks.list.mockResolvedValue([machineName()]);
		renderTab();
		const table = await screen.findByRole("table");
		expect(within(table).getByText("ha.example.org")).toBeTruthy();
		expect(within(table).getByText("Cloudflare Access")).toBeTruthy();
		expect(
			within(table).getByRole("columnheader", { name: "Points at" }),
		).toBeTruthy();
		expect(within(table).getByText("10.0.0.41:8123 http")).toBeTruthy();
		expect(table.textContent).not.toMatch(/:1\b/);
	});

	it("a name of a running machine at its pinned address shows no 'not served' reason", async () => {
		mocks.list.mockResolvedValue([machineName()]);
		renderTab();
		await screen.findByRole("table");
		expect(screen.queryByText(/not served/)).toBe(null);
	});

	it("says why a name is not served: the machine is not running", async () => {
		mocks.list.mockResolvedValue([machineName()]);
		renderTab(ALL, detailOf({ ...DEBIAN, state: "stopped", ip: null }));
		await screen.findByRole("table");
		expect(
			screen.getByText("not served: the machine is not running"),
		).toBeTruthy();
	});

	it("says why a name is not served: the machine now reports another address", async () => {
		mocks.list.mockResolvedValue([machineName()]);
		renderTab(ALL, detailOf({ ...DEBIAN, ip: "10.0.0.99" }));
		await screen.findByRole("table");
		expect(
			screen.getByText(
				"not served: the machine now reports 10.0.0.99; save the name again",
			),
		).toBeTruthy();
	});

	it("each name gets its own reason: one pinned to an old address, one to the current", async () => {
		mocks.list.mockResolvedValue([
			machineName(),
			machineName({
				id: "h-old",
				hostname: "old.example.org",
				label: "old",
				target: {
					host: "10.0.0.7",
					port: 8123,
					scheme: "http",
					tlsInsecure: false,
				},
			}),
		]);
		renderTab();
		const table = await screen.findByRole("table");
		expect(within(table).getByText("10.0.0.7:8123 http")).toBeTruthy();
		expect(
			screen.getByText(
				"not served: the machine now reports 10.0.0.41; save the name again",
			),
		).toBeTruthy();
	});

	it("a disabled name shows no 'not served' reason (it already says Disabled)", async () => {
		mocks.list.mockResolvedValue([machineName({ enabled: false })]);
		renderTab(ALL, detailOf({ ...DEBIAN, state: "stopped", ip: null }));
		await screen.findByRole("table");
		expect(screen.queryByText(/not served/)).toBe(null);
	});

	it("editing a name at its current address sends only the access policy", async () => {
		const user = userEvent.setup();
		mocks.list.mockResolvedValue([machineName()]);
		renderTab();
		await screen.findByRole("table");
		await user.click(
			screen.getByRole("button", { name: "Actions for ha.example.org" }),
		);
		await user.click(await screen.findByRole("menuitem", { name: /Edit/ }));
		const dialog = await screen.findByRole("dialog");
		await user.click(
			await within(dialog).findByRole("button", { name: "Save changes" }),
		);
		await waitFor(() => expect(mocks.update).toHaveBeenCalledTimes(1));
		expect(mocks.update).toHaveBeenCalledWith({
			id: "h-ha",
			access: { mode: "access", emails: ["me@example.org"] },
		});
	});

	it("editing the access of a name of a stopped machine (no address) sends only the access policy", async () => {
		const user = userEvent.setup();
		mocks.list.mockResolvedValue([machineName()]);
		renderTab(ALL, detailOf({ ...DEBIAN, state: "stopped", ip: null }));
		await screen.findByRole("table");
		await user.click(
			screen.getByRole("button", { name: "Actions for ha.example.org" }),
		);
		await user.click(await screen.findByRole("menuitem", { name: /Edit/ }));
		const dialog = await screen.findByRole("dialog");
		await user.click(
			await within(dialog).findByRole("button", { name: "Save changes" }),
		);
		await waitFor(() => expect(mocks.update).toHaveBeenCalledTimes(1));
		expect(mocks.update).toHaveBeenCalledWith({
			id: "h-ha",
			access: { mode: "access", emails: ["me@example.org"] },
		});
	});

	it("a name pinned to an old address is saved again: the dialog re-pins the current address", async () => {
		const user = userEvent.setup();
		mocks.list.mockResolvedValue([
			machineName({
				target: {
					host: "10.0.0.40",
					port: 8123,
					scheme: "http",
					tlsInsecure: false,
				},
			}),
		]);
		renderTab();
		await screen.findByRole("table");
		await user.click(
			screen.getByRole("button", { name: "Actions for ha.example.org" }),
		);
		await user.click(await screen.findByRole("menuitem", { name: /Edit/ }));
		const dialog = await screen.findByRole("dialog");
		await user.click(
			await within(dialog).findByRole("button", { name: "Save again" }),
		);
		await waitFor(() => expect(mocks.update).toHaveBeenCalledTimes(1));
		expect(mocks.update).toHaveBeenCalledWith({
			id: "h-ha",
			access: { mode: "access", emails: ["me@example.org"] },
			target: { port: 8123, scheme: "http", tlsInsecure: false },
		});
	});

	it("deleting a name asks first and calls machines.hostnames.remove", async () => {
		const user = userEvent.setup();
		mocks.list.mockResolvedValue([machineName()]);
		renderTab();
		await screen.findByRole("table");
		await user.click(
			screen.getByRole("button", { name: "Actions for ha.example.org" }),
		);
		await user.click(
			await screen.findByRole("menuitem", { name: /Remove address/ }),
		);
		expect(mocks.remove).not.toHaveBeenCalled();
		await user.click(
			await screen.findByRole("button", { name: "Remove address" }),
		);
		await waitFor(() =>
			expect(mocks.remove).toHaveBeenCalledWith({ id: "h-ha" }),
		);
	});

	it("a name with a DNS conflict shows the take over action behind a confirmation", async () => {
		const user = userEvent.setup();
		mocks.list.mockResolvedValue([machineName({ dns: "conflict" })]);
		renderTab();
		await screen.findByRole("table");
		await user.click(
			screen.getByRole("button", { name: "Actions for ha.example.org" }),
		);
		await user.click(
			await screen.findByRole("menuitem", { name: /Take over the DNS record/ }),
		);
		expect(mocks.takeOver).not.toHaveBeenCalled();
		await user.click(
			await screen.findByRole("button", { name: "Take over address" }),
		);
		await waitFor(() =>
			expect(mocks.takeOver).toHaveBeenCalledWith({ id: "h-ha" }),
		);
	});

	it("the desktop switch of the second address changes only its own route", async () => {
		mocks.webGet.mockResolvedValue([SAVED, SECOND]);
		mocks.services.mockResolvedValue(TWO_ROUTES);
		const user = userEvent.setup();
		renderTab(DESKTOP);
		await waitFor(() => expect(addressRows()).toHaveLength(2));
		const only = await within(addressRows()[1] as HTMLElement).findByRole(
			"switch",
			{ name: "Only through the neod desktop" },
		);
		expect((only as HTMLInputElement).checked).toBe(false);
		await user.click(only);
		await waitFor(() =>
			expect(mocks.setAuth).toHaveBeenCalledWith({
				routeId: "bbbbbbbbbbbb",
				auth: "neo",
			}),
		);
		expect(mocks.setAuth).toHaveBeenCalledTimes(1);
	});

	it("Open in desktop on each address opens that address's own route", async () => {
		mocks.webGet.mockResolvedValue([SAVED, SECOND]);
		mocks.services.mockResolvedValue(TWO_ROUTES);
		const open = vi.fn();
		const user = userEvent.setup();
		renderTab(DESKTOP, detailOf(DEBIAN), open);
		await waitFor(() => expect(addressRows()).toHaveLength(2));
		await user.click(
			await within(addressRows()[1] as HTMLElement).findByRole("button", {
				name: "Open in desktop",
			}),
		);
		await user.click(
			await within(addressRows()[0] as HTMLElement).findByRole("button", {
				name: "Open in desktop",
			}),
		);
		expect(open.mock.calls).toEqual([["bbbbbbbbbbbb"], ["aaaaaaaaaaaa"]]);
	});

	it("has no accessibility violations", async () => {
		mocks.list.mockResolvedValue([machineName()]);
		renderTab();
		await screen.findByRole("table");
		expect((await axe(document.body)).violations.map((v) => v.id)).toEqual([]);
	});
});

describe("machine PublishingTab: a change of a public name that would open an app beside its sign-in", () => {
	const WHAT =
		"wiki.lab.example.org asks for sign-in with neod, and ha.example.org would be open beside it";
	const refusing = async (input: { widen?: boolean }) => {
		if (!input.widen)
			throw trpcError(
				`${WHAT}. Send widen: true (your password is asked), or switch that sign-in off first.`,
				"INVALID",
			);
		return [];
	};

	it.each([
		{
			change: "removing it",
			call: mocks.remove,
			entry: /Remove address/,
			confirm: "Remove address",
		},
		{
			change: "switching it off",
			call: mocks.update,
			entry: /Disable/,
			confirm: null,
		},
	])(
		"$change says what would open and sends widen after the password",
		async ({ call, entry, confirm }) => {
			mocks.list.mockResolvedValue([machineName()]);
			call.mockImplementation(refusing);
			const user = userEvent.setup();
			renderTab();
			await user.click(
				await screen.findByRole("button", {
					name: "Actions for ha.example.org",
				}),
			);
			await user.click(await screen.findByRole("menuitem", { name: entry }));
			if (confirm)
				await user.click(await screen.findByRole("button", { name: confirm }));
			const question = await screen.findByRole("dialog", {
				name: "Confirm it's you",
			});
			expect(within(question).getByText(`${WHAT}.`)).toBeTruthy();
			expect(call).toHaveBeenCalledTimes(1);
			await user.type(within(question).getByLabelText("Password"), "pw");
			await user.click(
				within(question).getByRole("button", { name: "Confirm" }),
			);
			await waitFor(() => expect(call).toHaveBeenCalledTimes(2));
			expect(call.mock.calls[1]?.[0]).toEqual({
				...(call.mock.calls[0]?.[0] as object),
				widen: true,
			});
		},
	);
});

describe("machine PublishingTab: who gets in at public addresses", () => {
	it("lists the names behind Cloudflare Access while sign-in to apps is on", async () => {
		mocks.list.mockResolvedValue([machineName()]);
		renderTab([...ALL, "app-login"]);
		expect(
			await screen.findByRole("button", {
				name: "Who gets in at ha.example.org",
			}),
		).toBeTruthy();
	});
});
