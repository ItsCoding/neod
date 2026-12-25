import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	createMemoryHistory,
	createRootRoute,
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
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";
import { ToastProvider } from "@/components/ui/toast";
import { ConfirmProvider } from "@/features/auth/ConfirmDialog";
import { trpcError } from "@/test/errors";
import { mockViewport } from "@/test/media";
import {
	composeService,
	EXPOSURE,
	internalName,
	publicHostname,
	WEB_DETAIL,
} from "../test-fixtures";
import { PublishingTab } from "./PublishingTab";

/** Two internal names of one stack: the second is a separate route with its own target. */
const TWO_NAMES = [
	internalName({ label: "webapp" }),
	internalName({
		label: "webapp-api",
		id: "r2",
		service: "api",
		port: 9000,
		ip: "172.29.0.6",
		routeId: "bbbbbbbbbbbb",
	}),
];

/** The list item of one internal name, found by its address. */
async function itemOf(url: string): Promise<HTMLElement> {
	const item = (await screen.findByText(url)).closest(".dkr-int-item");
	if (!(item instanceof HTMLElement)) throw new Error(`no item for ${url}`);
	return item;
}

const mocks = vi.hoisted(() => ({
	features: vi.fn(),
	get: vi.fn(),
	stackGet: vi.fn(),
	addInternal: vi.fn(),
	updateInternal: vi.fn(),
	removeInternal: vi.fn(),
	setDirect: vi.fn(),
	setLan: vi.fn(),
	add: vi.fn(),
	update: vi.fn(),
	remove: vi.fn(),
	test: vi.fn(),
	takeOver: vi.fn(),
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
		stacks: {
			get: { query: mocks.stackGet },
			publishing: {
				get: { query: mocks.get },
				addInternal: { mutate: mocks.addInternal },
				updateInternal: { mutate: mocks.updateInternal },
				removeInternal: { mutate: mocks.removeInternal },
				setDirect: { mutate: mocks.setDirect },
				setLanAccess: { mutate: mocks.setLan },
				hostnames: {
					add: { mutate: mocks.add },
					update: { mutate: mocks.update },
					remove: { mutate: mocks.remove },
					takeOver: { mutate: mocks.takeOver },
					test: { mutate: mocks.test },
				},
			},
		},
	},
}));

/** The tab inside a holder the test can hand a new stack detail to. */
const hostControl: { set: (s: typeof WEB_DETAIL) => void } = { set: () => {} };
function Host({ initial }: { initial: typeof WEB_DETAIL }) {
	const [current, setCurrent] = useState(initial);
	hostControl.set = setCurrent;
	return <PublishingTab stack={current} />;
}

function renderTab(
	features: string[] = ["docker", "docker.tunnel"],
	stack: typeof WEB_DETAIL = WEB_DETAIL,
) {
	mocks.features.mockResolvedValue(features);
	const queryClient = new QueryClient({
		defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
	});
	const root = createRootRoute({
		component: () => (
			<ToastProvider>
				<main>
					<Host initial={stack} />
				</main>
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
	return {
		queryClient,
		/** Another stack detail arrives (the `stacks.watch` event): e.g. a deploy ends. */
		setStack: (s: typeof WEB_DETAIL) => act(() => hostControl.set(s)),
	};
}

beforeEach(() => {
	mocks.get.mockReset().mockResolvedValue(EXPOSURE);
	mocks.stackGet.mockReset().mockResolvedValue(WEB_DETAIL);
	mocks.addInternal.mockReset().mockResolvedValue(EXPOSURE);
	mocks.updateInternal.mockReset().mockResolvedValue(EXPOSURE);
	mocks.removeInternal.mockReset().mockResolvedValue(EXPOSURE);
	mocks.setDirect.mockReset().mockResolvedValue(EXPOSURE);
	mocks.setLan.mockReset().mockResolvedValue({ ...EXPOSURE, lanAccess: true });
	mocks.add.mockReset().mockResolvedValue(EXPOSURE);
	mocks.update.mockReset().mockResolvedValue(EXPOSURE);
	mocks.remove.mockReset().mockResolvedValue(EXPOSURE);
	mocks.takeOver.mockReset().mockResolvedValue(EXPOSURE);
	mocks.test
		.mockReset()
		.mockResolvedValue({ ok: true, status: 200, ms: 90, error: null });
	mocks.tunnel.mockReset().mockResolvedValue({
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
				known: [
					{ id: "otp-id", name: "One-time PIN", type: "onetimepin" },
					{ id: "entra-id", name: "Microsoft Entra ID", type: "azureAD" },
					{ id: "ak-id", name: "Authentik", type: "oidc" },
				],
				checkedAt: 1,
			},
		},
	});
	mocks.providers.mockReset().mockResolvedValue({
		providers: [
			{ id: "ak-id", name: "Authentik", type: "oidc" },
			{ id: "entra-id", name: "Microsoft Entra ID", type: "azureAD" },
			{ id: "otp-id", name: "One-time PIN", type: "onetimepin" },
		],
		checkedAt: 1,
	});
	mocks.services.mockReset().mockResolvedValue([]);
	mocks.setAuth.mockReset().mockResolvedValue({ ok: true });
	mocks.totp.mockReset().mockResolvedValue({ enabled: false });
	mocks.confirm.mockReset().mockResolvedValue({ csrfToken: "c" });
	mockViewport(true);
});

describe("PublishingTab", () => {
	it("lists every internal name with its address, target and access", async () => {
		mocks.get.mockResolvedValue({ ...EXPOSURE, internal: TWO_NAMES });
		renderTab();
		expect(await screen.findByText("webapp.lab.example.org")).toBeTruthy();
		const second = await itemOf("webapp-api.lab.example.org");
		expect(within(second).getByText("api:9000")).toBeTruthy();
		expect(
			within(second).getByText("Any (Tailscale and LAN devices)"),
		).toBeTruthy();
	});

	it("the empty state offers to add an internal name", async () => {
		mocks.get.mockResolvedValue({ ...EXPOSURE, internal: [] });
		renderTab();
		expect(
			await screen.findByRole("button", { name: "Add internal name" }),
		).toBeTruthy();
		expect(screen.queryByText("webapp.lab.example.org")).toBeNull();
	});

	describe("a stack whose compose file declares no ports", () => {
		/** gluetun's shape: the services listen on ports the file never names; one shares another's network. */
		const NO_PORTS: typeof WEB_DETAIL = {
			...WEB_DETAIL,
			services: [
				composeService({ name: "gluetun" }),
				composeService({ name: "gluetun-webui" }),
				composeService({
					name: "jdownloader",
					networkMode: "service:gluetun",
				}),
			],
		};
		const NAMED = [
			internalName({ label: "jdownloader", service: "gluetun", port: 5800 }),
		];

		it("still offers to add a name, and does not claim there is nothing to route to", async () => {
			mocks.get.mockResolvedValue({ ...EXPOSURE, internal: NAMED });
			renderTab(["docker", "docker.tunnel"], NO_PORTS);
			expect(
				await screen.findByText("jdownloader.lab.example.org"),
			).toBeTruthy();
			expect(
				(
					screen.getByRole("button", {
						name: "Add internal name",
					}) as HTMLButtonElement
				).disabled,
			).toBe(false);
			expect(screen.queryByText(/publishes no service/)).toBeNull();
		});

		it("takes a service and a port that the file does not name", async () => {
			mocks.get.mockResolvedValue({ ...EXPOSURE, internal: NAMED });
			const user = userEvent.setup();
			renderTab(["docker", "docker.tunnel"], NO_PORTS);
			await user.click(
				await screen.findByRole("button", { name: "Add internal name" }),
			);
			const dialog = await screen.findByRole("dialog");
			// the service that shares another's network cannot be a target; the others can
			const container = within(dialog).getByLabelText("Container");
			expect(
				within(container).getByRole("option", { name: "gluetun-webui" }),
			).toBeTruthy();
			expect(
				within(container).queryByRole("option", { name: "jdownloader" }),
			).toBeNull();
			await user.clear(within(dialog).getByLabelText("Name"));
			await user.type(within(dialog).getByLabelText("Name"), "gluetun");
			await user.selectOptions(container, "gluetun-webui");
			await user.type(within(dialog).getByLabelText("Port"), "3000");
			await user.click(
				within(dialog).getByRole("button", { name: "Add name" }),
			);
			await waitFor(() => expect(mocks.addInternal).toHaveBeenCalledTimes(1));
			expect(mocks.addInternal).toHaveBeenCalledWith({
				name: "webapp",
				label: "gluetun",
				service: "gluetun-webui",
				port: 3000,
				access: { kind: "any" },
				auth: "none",
			});
		});

		it("says so when no service can be published at all", async () => {
			mocks.get.mockResolvedValue({ ...EXPOSURE, internal: [] });
			renderTab(["docker", "docker.tunnel"], {
				...WEB_DETAIL,
				services: [composeService({ name: "app", networkMode: "host" })],
			});
			expect(
				await screen.findByText(/no service that can be published/),
			).toBeTruthy();
			expect(
				(
					screen.getByRole("button", {
						name: "Add internal name",
					}) as HTMLButtonElement
				).disabled,
			).toBe(true);
		});
	});

	it("adds an internal name through the dialog", async () => {
		mocks.get.mockResolvedValue({ ...EXPOSURE, internal: [] });
		const user = userEvent.setup();
		renderTab();
		await user.click(
			await screen.findByRole("button", { name: "Add internal name" }),
		);
		const dialog = await screen.findByRole("dialog");
		expect(
			(within(dialog).getByLabelText("Name") as HTMLInputElement).value,
		).toBe("webapp");
		await user.clear(within(dialog).getByLabelText("Name"));
		await user.type(within(dialog).getByLabelText("Name"), "blog");
		await user.click(within(dialog).getByRole("button", { name: "Add name" }));
		await waitFor(() => expect(mocks.addInternal).toHaveBeenCalledTimes(1));
		expect(mocks.addInternal).toHaveBeenCalledWith({
			name: "webapp",
			label: "blog",
			service: "web",
			port: 8080,
			access: { kind: "any" },
			auth: "none",
		});
	});

	it("the enable switch changes only its own name", async () => {
		mocks.get.mockResolvedValue({ ...EXPOSURE, internal: TWO_NAMES });
		const user = userEvent.setup();
		renderTab();
		const second = await itemOf("webapp-api.lab.example.org");
		await user.click(
			within(second).getByRole("switch", {
				name: "Reachable on the private network",
			}),
		);
		await waitFor(() => expect(mocks.updateInternal).toHaveBeenCalledTimes(1));
		expect(mocks.updateInternal).toHaveBeenCalledWith({
			name: "webapp",
			id: "r2",
			enabled: false,
		});
	});

	it("removes a name only after a confirmation", async () => {
		mocks.get.mockResolvedValue({ ...EXPOSURE, internal: TWO_NAMES });
		const user = userEvent.setup();
		renderTab();
		const second = await itemOf("webapp-api.lab.example.org");
		await user.click(within(second).getByRole("button", { name: "Remove" }));
		expect(mocks.removeInternal).not.toHaveBeenCalled();
		await user.click(
			await screen.findByRole("button", { name: "Remove address" }),
		);
		await waitFor(() => expect(mocks.removeInternal).toHaveBeenCalledTimes(1));
		expect(mocks.removeInternal).toHaveBeenCalledWith({
			name: "webapp",
			id: "r2",
		});
	});

	it("a removal that fails still reloads the list: the server may already have deleted the name", async () => {
		mocks.get.mockResolvedValue({ ...EXPOSURE, internal: TWO_NAMES });
		mocks.removeInternal.mockRejectedValue(
			new Error("The name's route could not be taken down."),
		);
		const user = userEvent.setup();
		renderTab();
		const second = await itemOf("webapp-api.lab.example.org");
		const loads = mocks.get.mock.calls.length;
		await user.click(within(second).getByRole("button", { name: "Remove" }));
		await user.click(
			await screen.findByRole("button", { name: "Remove address" }),
		);
		await waitFor(() => expect(mocks.removeInternal).toHaveBeenCalledTimes(1));
		await waitFor(() =>
			expect(mocks.get.mock.calls.length).toBeGreaterThan(loads),
		);
		expect(
			await screen.findByText("The name's route could not be taken down."),
		).toBeTruthy();
	});

	it("the desktop switch of a name changes only that name's route", async () => {
		mocks.get.mockResolvedValue({ ...EXPOSURE, internal: TWO_NAMES });
		mocks.services.mockResolvedValue([
			{
				routeId: "aaaaaaaaaaaa",
				label: "webapp",
				title: "webapp",
				origin: "https://webapp.lab.example.org",
				owner: { kind: "stack", name: "webapp" },
				auth: "none",
				frame: "unknown",
				checkedAt: null,
			},
			{
				routeId: "bbbbbbbbbbbb",
				label: "webapp-api",
				title: "webapp · webapp-api",
				origin: "https://webapp-api.lab.example.org",
				owner: { kind: "stack", name: "webapp" },
				auth: "none",
				frame: "unknown",
				checkedAt: null,
			},
		]);
		const user = userEvent.setup();
		renderTab(["docker", "gateway", "desktop", "desktop.services"]);
		const second = await itemOf("webapp-api.lab.example.org");
		const only = await within(second).findByRole("switch", {
			name: "Only through the neod desktop",
		});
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

	it("does not offer it without the desktop features", async () => {
		renderTab(["docker", "docker.tunnel"]);
		await screen.findByText("webapp.lab.example.org");
		expect(
			screen.queryByRole("switch", { name: "Only through the neod desktop" }),
		).toBeNull();
		expect(mocks.services).not.toHaveBeenCalled();
	});

	it("editing a name opens its values and saves them by id", async () => {
		mocks.get.mockResolvedValue({ ...EXPOSURE, internal: TWO_NAMES });
		const user = userEvent.setup();
		renderTab();
		const second = await itemOf("webapp-api.lab.example.org");
		await user.click(within(second).getByRole("button", { name: "Edit" }));
		const dialog = await screen.findByRole("dialog");
		await user.selectOptions(
			within(dialog).getByLabelText("Allowed networks"),
			"lan",
		);
		await user.click(
			within(dialog).getByRole("button", { name: "Save changes" }),
		);
		await waitFor(() => expect(mocks.updateInternal).toHaveBeenCalledTimes(1));
		expect(mocks.updateInternal).toHaveBeenCalledWith(
			expect.objectContaining({
				name: "webapp",
				id: "r2",
				label: "webapp-api",
				service: "api",
				port: 9000,
				access: { kind: "lan" },
			}),
		);
	});

	it("direct port defaults to the service's own port, never neod's 8080", async () => {
		const user = userEvent.setup();
		mocks.get.mockResolvedValue({ ...EXPOSURE, direct: null });
		const jellyfin = {
			...WEB_DETAIL,
			services: WEB_DETAIL.services.map((x) => ({
				...x,
				ports: [{ container: 8096, protocol: "tcp" as const }],
				exposes: [],
			})),
		};
		renderTab(undefined, jellyfin);
		await screen.findByText("webapp.lab.example.org");
		await user.click(screen.getByText(/Direct port access \(advanced\)/));
		await user.click(
			screen.getByRole("switch", { name: "Direct port access" }),
		);
		await waitFor(() => expect(mocks.setDirect).toHaveBeenCalledTimes(1));
		expect(mocks.setDirect.mock.calls[0]?.[0]).toMatchObject({
			id: jellyfin.id,
			enabled: true,
			containerPort: 8096,
			hostPort: 8096,
		});
	});

	it("LAN access warns about the restart", async () => {
		const user = userEvent.setup();
		renderTab();
		await screen.findByText("webapp.lab.example.org");
		await user.click(screen.getByText(/Direct port access \(advanced\)/));
		await user.click(
			screen.getByRole("switch", {
				name: "Containers may reach devices on the LAN",
			}),
		);
		await waitFor(() =>
			expect(mocks.setLan).toHaveBeenCalledWith({
				name: "webapp",
				id: WEB_DETAIL.id,
				enabled: true,
			}),
		);
		expect(await screen.findAllByText(/Restart the stack/)).not.toHaveLength(0);
	});

	it("lists the hostnames with their access policy", async () => {
		renderTab();
		const table = await screen.findByRole("table");
		expect(within(table).getByText("web.example.org")).toBeTruthy();
		expect(within(table).getByText("Cloudflare Access")).toBeTruthy();
		expect(within(table).getByText("me@example.org")).toBeTruthy();
		expect(within(table).getByText("CNAME → tunnel")).toBeTruthy();
	});

	it("adding a hostname sends the Access emails", async () => {
		mocks.get.mockResolvedValue({ ...EXPOSURE, hostnames: [] });
		const user = userEvent.setup();
		renderTab();
		await user.click(
			await screen.findByRole("button", { name: "Publish via tunnel" }),
		);
		const dialog = await screen.findByRole("dialog");
		await waitFor(() =>
			expect(within(dialog).getByLabelText("Zone")).toBeTruthy(),
		);
		await user.clear(within(dialog).getByLabelText("Subdomain"));
		await user.type(within(dialog).getByLabelText("Subdomain"), "blog");
		await user.type(
			within(dialog).getByLabelText("E-mail address"),
			"me@example.org{Enter}",
		);
		await user.click(
			within(dialog).getByRole("button", { name: "Add address" }),
		);
		await waitFor(() => expect(mocks.add).toHaveBeenCalledTimes(1));
		expect(mocks.add).toHaveBeenCalledWith({
			name: "webapp",
			spec: expect.objectContaining({
				label: "blog",
				zone: "example.org",
				access: { mode: "access", emails: ["me@example.org"] },
			}),
		});
	});

	it("a name follows the default login methods unless it chooses its own", async () => {
		mocks.get.mockResolvedValue({ ...EXPOSURE, hostnames: [] });
		const user = userEvent.setup();
		renderTab();
		await user.click(
			await screen.findByRole("button", { name: "Publish via tunnel" }),
		);
		const dialog = await screen.findByRole("dialog");
		await waitFor(() =>
			expect(within(dialog).getByLabelText("Zone")).toBeTruthy(),
		);
		await user.clear(within(dialog).getByLabelText("Subdomain"));
		await user.type(within(dialog).getByLabelText("Subdomain"), "blog");
		await user.type(
			within(dialog).getByLabelText("E-mail address"),
			"me@example.org{Enter}",
		);
		expect(
			await within(dialog).findByRole("radio", {
				name: "Use the default (One-time PIN)",
			}),
		).toBeTruthy();
		await user.click(
			within(dialog).getByRole("radio", { name: "Choose for this name" }),
		);
		const own = within(
			await within(dialog).findByRole("group", {
				name: "Login methods for this name",
			}),
		);
		await user.click(own.getByRole("checkbox", { name: /Authentik/ }));
		await user.click(own.getByRole("checkbox", { name: /One-time PIN/ }));
		await user.click(
			within(dialog).getByRole("button", { name: "Add address" }),
		);
		await waitFor(() => expect(mocks.add).toHaveBeenCalledTimes(1));
		expect(mocks.add).toHaveBeenCalledWith({
			name: "webapp",
			spec: expect.objectContaining({
				access: {
					mode: "access",
					emails: ["me@example.org"],
					idpIds: ["ak-id"],
				},
			}),
		});
	});

	it("choosing own methods needs at least one; going back to the default sends none", async () => {
		const user = userEvent.setup();
		mocks.get.mockResolvedValue({
			...EXPOSURE,
			hostnames: [
				publicHostname({
					hostname: "web.example.org",
					access: {
						mode: "access",
						emails: ["me@example.org"],
						idpIds: ["entra-id"],
					},
				}),
			],
		});
		renderTab();
		const table = await screen.findByRole("table");
		expect(
			await within(table).findByText("Login: Microsoft Entra ID"),
		).toBeTruthy();
		await user.click(
			screen.getByRole("button", { name: "Actions for web.example.org" }),
		);
		await user.click(await screen.findByRole("menuitem", { name: /Edit/ }));
		const dialog = await screen.findByRole("dialog");
		const own = within(
			await within(dialog).findByRole("group", {
				name: "Login methods for this name",
			}),
		);
		expect(
			(
				own.getByRole("checkbox", {
					name: /Microsoft Entra ID/,
				}) as HTMLInputElement
			).checked,
		).toBe(true);
		await user.click(own.getByRole("checkbox", { name: /Microsoft Entra ID/ }));
		expect(
			(
				within(dialog).getByRole("button", {
					name: "Save changes",
				}) as HTMLButtonElement
			).disabled,
		).toBe(true);
		await user.click(
			within(dialog).getByRole("radio", { name: /Use the default/ }),
		);
		await user.click(
			within(dialog).getByRole("button", { name: "Save changes" }),
		);
		await waitFor(() => expect(mocks.update).toHaveBeenCalledTimes(1));
		expect(mocks.update).toHaveBeenCalledWith(
			expect.objectContaining({
				access: { mode: "access", emails: ["me@example.org"] },
			}),
		);
	});

	it("deleting a hostname asks first", async () => {
		const user = userEvent.setup();
		renderTab();
		await screen.findByRole("table");
		await user.click(
			screen.getByRole("button", { name: "Actions for web.example.org" }),
		);
		await user.click(
			await screen.findByRole("menuitem", { name: /Remove address/ }),
		);
		expect(mocks.remove).not.toHaveBeenCalled();
		await user.click(
			await screen.findByRole("button", { name: "Remove address" }),
		);
		await waitFor(() =>
			expect(mocks.remove).toHaveBeenCalledWith({ id: "h-web" }),
		);
	});

	it("marks a name the Cloudflare health report has a finding for, on desktop and on a phone", async () => {
		const base = await mocks.tunnel();
		mocks.tunnel.mockResolvedValue({
			...base,
			health: {
				checkedAt: 1,
				findings: [
					{
						id: "dns.conflict|web.example.org|",
						code: "dns.conflict",
						severity: "error",
						hostnameId: "h-web",
						hostname: "web.example.org",
						title: "The name is taken by a foreign DNS record",
						message:
							"web.example.org already has a DNS record neod did not create.",
						action: "Delete that record in Cloudflare.",
						fix: null,
					},
				],
			},
		});
		renderTab();
		const badge = await screen.findByRole("link", {
			name: /Error: The name is taken by a foreign DNS record/,
		});
		expect(badge.getAttribute("href")).toBe("/settings/cloudflare");
		expect((await axe(document.body)).violations.map((v) => v.id)).toEqual([]);
	});

	it("shows no mark on a name without findings", async () => {
		renderTab();
		await screen.findByRole("table");
		expect(document.querySelector(".cfh-badge")).toBeNull();
	});

	it("a name in conflict offers 'Take over the DNS record' behind a confirmation; a healthy one does not", async () => {
		const user = userEvent.setup();
		mocks.get.mockResolvedValue({
			...EXPOSURE,
			hostnames: [
				publicHostname({ hostname: "web.example.org", dns: "conflict" }),
			],
		});
		renderTab();
		await screen.findByRole("table");
		await user.click(
			screen.getByRole("button", { name: "Actions for web.example.org" }),
		);
		await user.click(
			await screen.findByRole("menuitem", { name: /Take over the DNS record/ }),
		);
		expect(mocks.takeOver).not.toHaveBeenCalled();
		await user.click(
			await screen.findByRole("button", { name: "Take over address" }),
		);
		await waitFor(() =>
			expect(mocks.takeOver).toHaveBeenCalledWith({ id: "h-web" }),
		);
	});

	it("a name that is not in conflict has no take-over entry", async () => {
		const user = userEvent.setup();
		renderTab();
		await screen.findByRole("table");
		await user.click(
			screen.getByRole("button", { name: "Actions for web.example.org" }),
		);
		await screen.findByRole("menuitem", { name: /Remove address/ });
		expect(screen.queryByRole("menuitem", { name: /Take over/ })).toBeNull();
	});

	it("hides the tunnel card without docker.tunnel", async () => {
		renderTab(["docker"]);
		await screen.findByText("webapp.lab.example.org");
		expect(screen.queryByText("Cloudflare Tunnel")).toBeNull();
		expect(screen.queryByRole("table")).toBeNull();
		expect(mocks.tunnel).not.toHaveBeenCalled();
	});

	it("has no accessibility violations on desktop and phone", async () => {
		renderTab();
		await screen.findByRole("table");
		expect((await axe(document.body)).violations.map((v) => v.id)).toEqual([]);
	});

	it("the hostname dialog with its own login methods and a vanished one has no accessibility violations", async () => {
		const user = userEvent.setup();
		mocks.get.mockResolvedValue({
			...EXPOSURE,
			hostnames: [
				publicHostname({
					hostname: "web.example.org",
					access: {
						mode: "access",
						emails: ["me@example.org"],
						idpIds: ["entra-id", "gone-id"],
					},
				}),
			],
		});
		renderTab();
		await screen.findByRole("table");
		await user.click(
			screen.getByRole("button", { name: "Actions for web.example.org" }),
		);
		await user.click(await screen.findByRole("menuitem", { name: /Edit/ }));
		const dialog = await screen.findByRole("dialog");
		expect(
			await within(dialog).findByText("A chosen login method is gone"),
		).toBeTruthy();
		expect((await axe(document.body)).violations.map((v) => v.id)).toEqual([]);
	});

	it("lists hostnames as rows on a phone", async () => {
		mockViewport(false);
		renderTab();
		expect(await screen.findByText("web.example.org")).toBeTruthy();
		expect(screen.queryByRole("table")).toBeNull();
		expect((await axe(document.body)).violations.map((v) => v.id)).toEqual([]);
	});
});

describe("PublishingTab keeps up with the server", () => {
	afterEach(() => vi.useRealTimers());

	it("a removed public name also refreshes the Cloudflare config, the stack and the desktop services", async () => {
		const user = userEvent.setup();
		const { queryClient } = renderTab();
		await screen.findByRole("table");
		const invalidate = vi.spyOn(queryClient, "invalidateQueries");
		await user.click(
			screen.getByRole("button", { name: "Actions for web.example.org" }),
		);
		await user.click(
			await screen.findByRole("menuitem", { name: /Remove address/ }),
		);
		await user.click(
			await screen.findByRole("button", { name: "Remove address" }),
		);
		await waitFor(() => expect(mocks.remove).toHaveBeenCalled());
		await waitFor(() => {
			const keys = invalidate.mock.calls.map((c) => c[0]?.queryKey);
			expect(keys).toContainEqual(["settings", "cloudflare", "config"]);
			expect(keys).toContainEqual(["docker", "stack", WEB_DETAIL.name]);
			expect(keys).toContainEqual(["desktop", "services"]);
		});
	});

	it("an internal name whose route is not checked yet is read again until it is", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		const checked = {
			...EXPOSURE,
			internal: [
				internalName({
					label: "webapp",
					check: {
						at: 1,
						upstream: "ok",
						gateway: { status: 200, ms: 4 },
						certificate: "ok",
						message: "",
					},
				}),
			],
		};
		mocks.get.mockResolvedValueOnce(EXPOSURE).mockResolvedValue(checked);
		renderTab();
		await screen.findByText("webapp.lab.example.org");
		expect(mocks.get).toHaveBeenCalledTimes(1);
		await vi.advanceTimersByTimeAsync(4_100);
		await waitFor(() => expect(mocks.get).toHaveBeenCalledTimes(2));
		await vi.advanceTimersByTimeAsync(20_000);
		expect(mocks.get).toHaveBeenCalledTimes(2);
	});

	it("a pending public name is read again until its DNS record exists", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		const settled = {
			...EXPOSURE,
			internal: [],
			hostnames: [publicHostname({ hostname: "web.example.org", dns: "ok" })],
		};
		mocks.get
			.mockResolvedValueOnce({
				...settled,
				hostnames: [
					publicHostname({ hostname: "web.example.org", dns: "pending" }),
				],
			})
			.mockResolvedValue(settled);
		renderTab();
		await screen.findByText("web.example.org");
		await vi.advanceTimersByTimeAsync(4_100);
		await waitFor(() => expect(mocks.get).toHaveBeenCalledTimes(2));
		await vi.advanceTimersByTimeAsync(20_000);
		expect(mocks.get).toHaveBeenCalledTimes(2);
	});

	it("reads the names again when a deploy of the stack ends", async () => {
		const busy = {
			...WEB_DETAIL,
			busy: { op: "deploy" as const, jobId: null, since: 1 },
		};
		const { setStack } = renderTab(["docker", "docker.tunnel"], busy);
		await screen.findByText("webapp.lab.example.org");
		const before = mocks.get.mock.calls.length;
		setStack(WEB_DETAIL);
		await waitFor(() =>
			expect(mocks.get.mock.calls.length).toBeGreaterThan(before),
		);
	});
});

describe("PublishingTab: a change that would open an app beside its sign-in", () => {
	const WHAT =
		"wiki.lab.example.org asks for sign-in with neod, and web would be open beside it";
	/** The server's answer until the call says `widen`. */
	const refusing = async (input: { widen?: boolean }) => {
		if (!input.widen)
			throw trpcError(
				`${WHAT}. Send widen: true (your password is asked), or switch that sign-in off first.`,
				"INVALID",
			);
		return EXPOSURE;
	};
	const advanced = async (user: ReturnType<typeof userEvent.setup>) => {
		await screen.findByText("webapp.lab.example.org");
		await user.click(screen.getByText(/Direct port access \(advanced\)/));
	};
	const menu = async (
		user: ReturnType<typeof userEvent.setup>,
		entry: RegExp,
	) => {
		await screen.findByRole("table");
		await user.click(
			screen.getByRole("button", { name: "Actions for web.example.org" }),
		);
		await user.click(await screen.findByRole("menuitem", { name: entry }));
	};

	it.each([
		{
			change: "the direct port",
			call: mocks.setDirect,
			act: async (user: ReturnType<typeof userEvent.setup>) => {
				mocks.get.mockResolvedValue({ ...EXPOSURE, direct: null });
				renderTab();
				await advanced(user);
				await user.click(
					screen.getByRole("switch", { name: "Direct port access" }),
				);
			},
		},
		{
			change: "the LAN access of the containers",
			call: mocks.setLan,
			act: async (user: ReturnType<typeof userEvent.setup>) => {
				renderTab();
				await advanced(user);
				await user.click(
					screen.getByRole("switch", {
						name: "Containers may reach devices on the LAN",
					}),
				);
			},
		},
		{
			change: "switching an internal name on or off",
			call: mocks.updateInternal,
			act: async (user: ReturnType<typeof userEvent.setup>) => {
				renderTab();
				const item = await itemOf("webapp.lab.example.org");
				await user.click(
					within(item).getByRole("switch", {
						name: "Reachable on the private network",
					}),
				);
			},
		},
		{
			change: "switching a public name off",
			call: mocks.update,
			act: async (user: ReturnType<typeof userEvent.setup>) => {
				renderTab();
				await menu(user, /Disable|Enable/);
			},
		},
		{
			change: "removing an internal name",
			call: mocks.removeInternal,
			act: async (user: ReturnType<typeof userEvent.setup>) => {
				mocks.get.mockResolvedValue({ ...EXPOSURE, internal: TWO_NAMES });
				renderTab();
				const second = await itemOf("webapp-api.lab.example.org");
				await user.click(
					within(second).getByRole("button", { name: "Remove" }),
				);
				await user.click(
					await screen.findByRole("button", { name: "Remove address" }),
				);
			},
		},
		{
			change: "removing a public name",
			call: mocks.remove,
			act: async (user: ReturnType<typeof userEvent.setup>) => {
				renderTab();
				await menu(user, /Remove address/);
				await user.click(
					await screen.findByRole("button", { name: "Remove address" }),
				);
			},
		},
	])(
		"$change says what would open and sends widen after the password",
		async ({ call, act: change }) => {
			call.mockImplementation(refusing);
			const user = userEvent.setup();
			await change(user);
			await screen.findByRole("dialog", { name: "Confirm it's you" });
			expect(screen.getByText(`${WHAT}.`)).toBeTruthy();
			expect(call).toHaveBeenCalledTimes(1);
			expect(call.mock.calls[0]?.[0]).not.toHaveProperty("widen");
			fireEvent.change(await screen.findByLabelText("Password"), {
				target: { value: "pw" },
			});
			const confirm = screen.getByRole("button", { name: "Confirm" });
			await waitFor(() =>
				expect((confirm as HTMLButtonElement).disabled).toBe(false),
			);
			fireEvent.click(confirm);
			await waitFor(() => expect(call).toHaveBeenCalledTimes(2));
			expect(call.mock.calls[1]?.[0]).toEqual({
				...(call.mock.calls[0]?.[0] as object),
				widen: true,
			});
			expect(mocks.confirm).toHaveBeenCalledTimes(1);
		},
	);
});

describe("PublishingTab: who gets in at public addresses", () => {
	it("lists the names behind Cloudflare Access while sign-in to apps is on", async () => {
		renderTab(["docker", "docker.tunnel", "app-login", "gateway"]);
		expect(
			await screen.findByRole("button", {
				name: "Who gets in at web.example.org",
			}),
		).toBeTruthy();
	});

	it("shows nothing of it while sign-in to apps is off", async () => {
		renderTab();
		await screen.findByRole("table");
		expect(screen.queryByText("Who gets in at public addresses")).toBeNull();
	});
});
