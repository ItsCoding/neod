import {
	type CloudflareStatus,
	PANEL_GATE_NO_LOGIN_METHODS,
} from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	createMemoryHistory,
	createRootRoute,
	createRoute,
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
import { confirmRequiredError, trpcError } from "@/test/errors";
import { mockViewport } from "@/test/media";
import { SettingsPage } from "../SettingsPage";
import { SettingsTabs } from "../SettingsTabs";
import { CloudflarePage } from "./CloudflarePage";

const TOKEN = "cfut_ThisIsTheSecretTokenThatMustNeverBeShown0123";

const mocks = vi.hoisted(() => ({
	features: vi.fn(),
	confirm: vi.fn(),
	status: vi.fn(),
	hostnames: vi.fn(),
	removeOrphan: vi.fn(),
	config: vi.fn(),
	logs: vi.fn(),
	setToken: vi.fn(),
	removeToken: vi.fn(),
	createTunnel: vi.fn(),
	restartTunnel: vi.fn(),
	recheck: vi.fn(),
	reconcile: vi.fn(),
	healthCheck: vi.fn(),
	healthFix: vi.fn(),
	accessDefaults: vi.fn(),
	panel: vi.fn(),
	providers: vi.fn(),
	setDefault: vi.fn(),
	outside: vi.fn(),
	takeDown: vi.fn(),
}));

vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		features: { list: { query: mocks.features } },
		totp: { status: { query: vi.fn().mockResolvedValue({ enabled: false }) } },
		host: { info: { query: vi.fn().mockResolvedValue({ timeZone: "UTC" }) } },
		auth: { confirm: { mutate: mocks.confirm } },
		signInProvider: {
			status: { query: mocks.outside },
			unpublish: { mutate: mocks.takeDown },
		},
		cloudflare: {
			status: { query: mocks.status },
			hostnames: { query: mocks.hostnames },
			removeOrphanHostname: { mutate: mocks.removeOrphan },
			config: { query: mocks.config },
			logs: { query: mocks.logs },
			setToken: { mutate: mocks.setToken },
			removeToken: { mutate: mocks.removeToken },
			createTunnel: { mutate: mocks.createTunnel },
			restartTunnel: { mutate: mocks.restartTunnel },
			recheck: { mutate: mocks.recheck },
			reconcile: { mutate: mocks.reconcile },
			health: {
				check: { mutate: mocks.healthCheck },
				fix: { mutate: mocks.healthFix },
			},
			accessDefaults: { mutate: mocks.accessDefaults },
			panel: { mutate: mocks.panel },
			access: {
				providers: { query: mocks.providers },
				setDefault: { mutate: mocks.setDefault },
			},
		},
	},
}));

const SCOPES = [
	"Account > Cloudflare Tunnel: Edit",
	"Account > Access: Apps and Policies: Edit",
	"Account > Access: Organizations, Identity Providers, and Groups: Read",
	"Zone > DNS: Edit",
	"Zone > Zone: Read",
];

const PROVIDERS = {
	providers: [
		{ id: "ak-id", name: "Authentik", type: "oidc" },
		{ id: "entra-id", name: "Microsoft Entra ID", type: "azureAD" },
		{ id: "otp-id", name: "One-time PIN", type: "onetimepin" },
	],
	checkedAt: Date.UTC(2026, 10, 4, 12),
};

function status(over: Partial<CloudflareStatus> = {}): CloudflareStatus {
	return {
		configured: true,
		token: {
			valid: true,
			scopes: SCOPES.map((scope) => ({ scope, ok: true })),
			checkedAt: Date.UTC(2026, 10, 4, 12),
			last4: "0123",
		},
		account: { id: "acc123", name: "Owner Account" },
		zones: ["example.org"],
		tunnel: {
			id: "tun-1",
			name: "neo-host",
			state: "healthy",
			connections: 4,
			since: Date.UTC(2026, 10, 4, 9),
			version: "2025.10.0",
		},
		access: {
			teamDomain: "myteam.cloudflareaccess.com",
			idps: {
				defaultIds: ["otp-id"],
				chosen: true,
				known: [
					{ id: "otp-id", name: "One-time PIN", type: "onetimepin" },
					{ id: "entra-id", name: "Microsoft Entra ID", type: "azureAD" },
					{ id: "ak-id", name: "Authentik", type: "oidc" },
				],
				checkedAt: Date.UTC(2026, 10, 4, 12),
			},
			defaultEmails: ["me@example.org"],
			sessionDuration: "24h",
		},
		panel: {
			hostname: null,
			idpIds: null,
			label: null,
			emails: [],
			enabled: false,
			gate: { ok: true, reason: null },
		},
		hooksHostname: null,
		health: null,
		...over,
	};
}

function renderAt(path: string, ui = <CloudflarePage />) {
	const root = createRootRoute();
	const page = () => ui;
	const router = createRouter({
		routeTree: root.addChildren([
			createRoute({
				getParentRoute: () => root,
				path: "/settings/cloudflare",
				component: page,
			}),
			createRoute({
				getParentRoute: () => root,
				path: "/settings/appearance",
				component: () => <p>first page</p>,
			}),
			createRoute({
				getParentRoute: () => root,
				path: "/settings",
				component: page,
			}),
			createRoute({
				getParentRoute: () => root,
				path: "/docker/$name/publishing",
				component: () => <p>publishing tab</p>,
			}),
		]),
		history: createMemoryHistory({ initialEntries: [path] }),
	});
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
	});
	return {
		router,
		...render(
			<QueryClientProvider client={client}>
				<ToastProvider>
					<ConfirmProvider>
						<RouterProvider router={router} />
					</ConfirmProvider>
				</ToastProvider>
			</QueryClientProvider>,
		),
	};
}

beforeEach(() => {
	for (const fn of Object.values(mocks)) fn.mockReset();
	mockViewport(true);
	mocks.features.mockResolvedValue([
		"home",
		"settings",
		"docker",
		"docker.tunnel",
	]);
	mocks.confirm.mockResolvedValue({ csrfToken: "t" });
	mocks.status.mockResolvedValue(status());
	mocks.hostnames.mockResolvedValue([]);
	mocks.config.mockResolvedValue({ ingress: [] });
	mocks.logs.mockResolvedValue({ lines: [] });
	mocks.setToken.mockResolvedValue(status());
	mocks.providers.mockResolvedValue(PROVIDERS);
	mocks.outside.mockResolvedValue({ name: null, broken: null, apps: [] });
});

describe("Settings > Cloudflare", () => {
	it("a missing scope shows the banner with its name", async () => {
		mocks.status.mockResolvedValue(
			status({
				token: {
					valid: true,
					checkedAt: Date.UTC(2026, 10, 4, 12),
					last4: "0123",
					scopes: SCOPES.map((scope, i) => ({ scope, ok: i !== 2 })),
				},
			}),
		);
		renderAt("/settings/cloudflare");
		expect(await screen.findByText("One permission is missing")).toBeTruthy();
		const banner = screen
			.getByText("One permission is missing")
			.closest(".banner") as HTMLElement;
		expect(banner.textContent).toContain(
			"Account > Access: Organizations, Identity Providers, and Groups: Read",
		);
		expect(screen.getByText("4 of 5 granted")).toBeTruthy();
		expect(screen.getAllByText("Missing").length).toBe(1);
	});

	it("shows the saved token as its last four characters only", async () => {
		renderAt("/settings/cloudflare");
		expect(await screen.findByText("•••• 0123")).toBeTruthy();
		expect(document.body.textContent).not.toContain("cfut_");
		// There is no field that holds the saved token: the only inputs for it appear in the dialog.
		expect(screen.queryByLabelText("New API token")).toBeNull();
	});

	it("rotate token needs a confirmation and never displays the token", async () => {
		mocks.setToken
			.mockRejectedValueOnce(confirmRequiredError())
			.mockResolvedValue(status());
		const user = userEvent.setup();
		renderAt("/settings/cloudflare");
		await user.click(
			await screen.findByRole("button", { name: "Rotate token…" }),
		);
		const field = await screen.findByLabelText("New API token");
		expect(field.getAttribute("type")).toBe("password");
		expect((field as HTMLInputElement).value).toBe("");
		await user.type(field, TOKEN);
		await user.click(screen.getByRole("button", { name: "Verify and save" }));
		expect(
			await screen.findByRole("heading", { name: "Confirm it's you" }),
		).toBeTruthy();
		// The page text never contains the token (the input's value is not text).
		expect(document.body.textContent).not.toContain(TOKEN);
		await user.type(screen.getByLabelText(/Password/), "pw");
		await user.click(
			screen.getByRole("button", { name: /Confirm|Continue|Sign/ }),
		);
		await waitFor(() => expect(mocks.setToken).toHaveBeenCalledTimes(2));
		expect(mocks.setToken).toHaveBeenLastCalledWith({ token: TOKEN });
		await waitFor(() =>
			expect(screen.queryByLabelText("New API token")).toBeNull(),
		);
		expect(document.body.textContent).not.toContain(TOKEN);
	});

	it("a refused token empties the field and the error does not repeat the token", async () => {
		mocks.setToken.mockRejectedValue(
			trpcError("Cloudflare does not accept that token", "INVALID"),
		);
		const user = userEvent.setup();
		renderAt("/settings/cloudflare");
		await user.click(
			await screen.findByRole("button", { name: "Rotate token…" }),
		);
		const field = await screen.findByLabelText("New API token");
		await user.type(field, TOKEN);
		await user.click(screen.getByRole("button", { name: "Verify and save" }));
		expect(
			await screen.findByText("Cloudflare does not accept that token"),
		).toBeTruthy();
		expect((field as HTMLInputElement).value).toBe("");
		expect(document.body.textContent).not.toContain(TOKEN);
	});

	it("a token that is too short is refused in the dialog without a call", async () => {
		const user = userEvent.setup();
		renderAt("/settings/cloudflare");
		await user.click(
			await screen.findByRole("button", { name: "Rotate token…" }),
		);
		await user.type(await screen.findByLabelText("New API token"), "short");
		await user.click(screen.getByRole("button", { name: "Verify and save" }));
		expect(await screen.findByText(/Paste the whole token/)).toBeTruthy();
		expect(mocks.setToken).not.toHaveBeenCalled();
	});

	it("without a token only the token step shows, with the permissions it needs and nothing after it", async () => {
		mocks.status.mockResolvedValue(
			status({
				configured: false,
				token: null,
				tunnel: null,
				account: null,
				zones: [],
			}),
		);
		renderAt("/settings/cloudflare");
		expect(
			await screen.findByRole("button", { name: "Add token…" }),
		).toBeTruthy();
		expect(screen.getByText("Connect Cloudflare")).toBeTruthy();
		expect(screen.getByText("Zone > DNS: Edit")).toBeTruthy();
		expect(screen.getByText("Account > Cloudflare Tunnel: Edit")).toBeTruthy();
		// the tunnel, the Access policy, the panel and the public addresses wait for the token
		expect(screen.queryByRole("button", { name: "Create tunnel" })).toBeNull();
		expect(screen.queryByRole("region", { name: "Tunnel" })).toBeNull();
		expect(
			screen.queryByRole("region", { name: "Panel publishing" }),
		).toBeNull();
		expect(screen.queryByRole("heading", { name: "Access policy" })).toBeNull();
		expect(
			screen.queryByRole("heading", { name: "Public addresses" }),
		).toBeNull();
	});

	it("creates the tunnel with a typed name", async () => {
		mocks.status.mockResolvedValue(status({ tunnel: null }));
		mocks.createTunnel.mockResolvedValue(status());
		const user = userEvent.setup();
		renderAt("/settings/cloudflare");
		const name = await screen.findByLabelText("Tunnel name");
		await user.clear(name);
		await user.type(name, "neo-lab");
		await user.click(screen.getByRole("button", { name: "Create tunnel" }));
		await waitFor(() =>
			expect(mocks.createTunnel).toHaveBeenCalledWith({ name: "neo-lab" }),
		);
	});

	it("restart asks first and shows the connector state", async () => {
		mocks.restartTunnel.mockResolvedValue({ ok: true });
		const user = userEvent.setup();
		renderAt("/settings/cloudflare");
		expect(await screen.findByText("Connected")).toBeTruthy();
		expect(screen.getByText("4 connections")).toBeTruthy();
		expect(screen.getByText("2025.10.0")).toBeTruthy();
		// The installer owns cloudflared: the page points at install.sh, it has no repair button.
		expect(screen.queryByRole("button", { name: /Repair/ })).toBeNull();
		expect(screen.getByText("install.sh")).toBeTruthy();
		await user.click(screen.getByRole("button", { name: "Restart tunnel" }));
		expect(mocks.restartTunnel).not.toHaveBeenCalled();
		const dialog = await screen.findByRole("dialog");
		await user.click(
			within(dialog).getByRole("button", { name: "Restart tunnel" }),
		);
		await waitFor(() => expect(mocks.restartTunnel).toHaveBeenCalledTimes(1));
	});

	it("the logs dialog shows cloudflared's lines with their level", async () => {
		mocks.logs.mockResolvedValue({
			lines: [
				"2026-11-05T09:00:01Z INF Registered tunnel connection connIndex=0",
				"2026-11-05T09:00:02Z ERR Unable to reach the origin",
			],
		});
		const user = userEvent.setup();
		renderAt("/settings/cloudflare");
		await user.click(await screen.findByRole("button", { name: "View logs" }));
		expect(
			await screen.findByText("Registered tunnel connection connIndex=0"),
		).toBeTruthy();
		expect(screen.getByText("Unable to reach the origin")).toBeTruthy();
	});

	it("saves the default Access policy through the confirm step", async () => {
		mocks.accessDefaults
			.mockRejectedValueOnce(confirmRequiredError())
			.mockResolvedValue(status());
		const user = userEvent.setup();
		renderAt("/settings/cloudflare");
		const team = await screen.findByLabelText("Team name");
		await user.clear(team);
		await user.type(team, "otherteam");
		await user.type(
			screen.getByLabelText("Add an allowed email"),
			"friend@example.org{enter}",
		);
		await user.click(
			screen.getAllByRole("button", { name: "Save" })[0] as HTMLElement,
		);
		await screen.findByRole("heading", { name: "Confirm it's you" });
		await user.type(screen.getByLabelText(/Password/), "pw");
		await user.click(
			screen.getByRole("button", { name: /Confirm|Continue|Sign/ }),
		);
		await waitFor(() => expect(mocks.accessDefaults).toHaveBeenCalledTimes(2));
		expect(mocks.accessDefaults).toHaveBeenLastCalledWith({
			teamDomain: "otherteam",
			sessionDuration: "24h",
			defaultEmails: ["me@example.org", "friend@example.org"],
		});
	});

	it("a saved team round-trips: the server's full name shows as the label and saves as the label", async () => {
		mocks.accessDefaults.mockResolvedValue(status());
		const user = userEvent.setup();
		renderAt("/settings/cloudflare");
		const team = (await screen.findByLabelText(
			"Team name",
		)) as HTMLInputElement;
		expect(team.value).toBe("myteam");
		// untouched, the form has nothing to save
		expect(screen.queryByText(/unsaved change/)).toBeNull();
		await user.selectOptions(screen.getByLabelText("Session duration"), "7d");
		expect(screen.getByText("1 unsaved change")).toBeTruthy();
		await user.click(
			screen.getAllByRole("button", { name: "Save" })[0] as HTMLElement,
		);
		await waitFor(() => expect(mocks.accessDefaults).toHaveBeenCalledTimes(1));
		expect(mocks.accessDefaults).toHaveBeenLastCalledWith({
			teamDomain: "myteam",
			sessionDuration: "7d",
			defaultEmails: ["me@example.org"],
		});
		// a pasted full name is taken too
		await user.clear(team);
		await user.type(team, "other.cloudflareaccess.com");
		await user.click(
			screen.getAllByRole("button", { name: "Save" })[0] as HTMLElement,
		);
		await waitFor(() => expect(mocks.accessDefaults).toHaveBeenCalledTimes(2));
		expect(mocks.accessDefaults).toHaveBeenLastCalledWith(
			expect.objectContaining({ teamDomain: "other" }),
		);
	});

	it("counts the unsaved changes of the Access policy and Discard puts the saved ones back", async () => {
		const user = userEvent.setup();
		renderAt("/settings/cloudflare");
		const team = (await screen.findByLabelText(
			"Team name",
		)) as HTMLInputElement;
		await user.clear(team);
		await user.type(team, "otherteam");
		await user.selectOptions(screen.getByLabelText("Session duration"), "7d");
		expect(screen.getByText("2 unsaved changes")).toBeTruthy();
		await user.click(screen.getByRole("button", { name: "Discard" }));
		expect(team.value).toBe("myteam");
		expect(
			(screen.getByLabelText("Session duration") as HTMLSelectElement).value,
		).toBe("24h");
		expect(screen.queryByText(/unsaved change/)).toBeNull();
		expect(mocks.accessDefaults).not.toHaveBeenCalled();
	});

	it("an invalid team name keeps Save blocked and says why", async () => {
		const user = userEvent.setup();
		renderAt("/settings/cloudflare");
		const team = await screen.findByLabelText("Team name");
		await user.clear(team);
		await user.type(team, "Bad Name!");
		expect(
			screen.getAllByText(/Use lowercase letters, digits or hyphens/).length,
		).toBeGreaterThan(0);
		await user.click(
			screen.getAllByRole("button", { name: "Save" })[0] as HTMLElement,
		);
		expect(mocks.accessDefaults).not.toHaveBeenCalled();
	});

	it("with no team saved yet, a change elsewhere shows the team error on the field that blocks Save", async () => {
		const base = status();
		mocks.status.mockResolvedValue(
			status({ access: { ...base.access, teamDomain: null } }),
		);
		const user = userEvent.setup();
		renderAt("/settings/cloudflare");
		const team = await screen.findByLabelText("Team name");
		expect(
			screen.queryByText(/Use lowercase letters, digits or hyphens/),
		).toBeNull();
		await user.selectOptions(screen.getByLabelText("Session duration"), "7d");
		expect(
			screen.getAllByText(/Use lowercase letters, digits or hyphens/).length,
		).toBeGreaterThan(0);
		expect(team.getAttribute("aria-invalid")).toBe("true");
	});

	it("refuses an email that is not an address", async () => {
		const user = userEvent.setup();
		renderAt("/settings/cloudflare");
		await user.type(
			await screen.findByLabelText("Add an allowed email"),
			"not-an-email{enter}",
		);
		expect(
			await screen.findByText(/is not a valid email address/),
		).toBeTruthy();
		expect(mocks.accessDefaults).not.toHaveBeenCalled();
	});

	it("panel publishing shows the gate reason from the server", async () => {
		mocks.status.mockResolvedValue(
			status({
				panel: {
					hostname: null,
					idpIds: null,
					label: null,
					emails: [],
					enabled: false,
					gate: {
						ok: false,
						reason: "Set up Cloudflare Access (the team domain) first",
					},
				},
			}),
		);
		renderAt("/settings/cloudflare");
		expect(
			await screen.findByText(
				"Set up Cloudflare Access (the team domain) first",
			),
		).toBeTruthy();
		const publish = screen.getByRole("button", {
			name: "Publish the panel…",
		}) as HTMLButtonElement;
		expect(publish.disabled).toBe(true);
		// The terminal warning is always there.
		expect(screen.getByText("The terminal becomes reachable")).toBeTruthy();
	});

	it("unpublishing takes the zone from the published name when no zone is known", async () => {
		// the token is gone, so the page knows no zone; the published name still tells it
		mocks.status.mockResolvedValue(
			status({
				zones: [],
				panel: {
					hostname: "dev-host.example.org",
					idpIds: null,
					label: "dev-host",
					emails: ["me@example.org"],
					enabled: true,
					gate: { ok: true, reason: null },
				},
			}),
		);
		mocks.panel.mockResolvedValue(status());
		const user = userEvent.setup();
		renderAt("/settings/cloudflare");
		await user.click(await screen.findByRole("button", { name: /^Unpublish/ }));
		const dialog = await screen.findByRole("dialog");
		await user.click(
			within(dialog).getByRole("button", { name: "Unpublish panel" }),
		);
		await waitFor(() =>
			expect(mocks.panel).toHaveBeenCalledWith({
				enabled: false,
				label: "dev-host",
				zone: "example.org",
				emails: ["me@example.org"],
			}),
		);
	});

	it("an unpublish with nothing to send shows an error", async () => {
		mocks.status.mockResolvedValue(
			status({
				zones: [],
				panel: {
					hostname: null,
					idpIds: null,
					label: "dev-host",
					emails: ["me@example.org"],
					enabled: true,
					gate: { ok: true, reason: null },
				},
			}),
		);
		const user = userEvent.setup();
		renderAt("/settings/cloudflare");
		await user.click(await screen.findByRole("button", { name: /^Unpublish/ }));
		const dialog = await screen.findByRole("dialog");
		await user.click(
			within(dialog).getByRole("button", { name: "Unpublish panel" }),
		);
		expect(
			await screen.findByText(/could not tell which name is published/),
		).toBeTruthy();
		expect(mocks.panel).not.toHaveBeenCalled();
	});

	it("publishes the panel after a confirmation that names the host", async () => {
		mocks.panel.mockResolvedValue(status());
		const user = userEvent.setup();
		renderAt("/settings/cloudflare");
		await user.click(
			await screen.findByRole("button", { name: "Publish the panel…" }),
		);
		const dialog = await screen.findByRole("dialog");
		expect(dialog.textContent).toContain("dev-host.example.org");
		await user.click(
			within(dialog).getByRole("button", { name: "Publish panel" }),
		);
		await waitFor(() =>
			expect(mocks.panel).toHaveBeenCalledWith({
				enabled: true,
				label: "dev-host",
				zone: "example.org",
				emails: ["me@example.org"],
			}),
		);
	});

	it("hostnames mirror links to the stack Publishing tab", async () => {
		mocks.hostnames.mockResolvedValue([
			publicHostname({ hostname: "web.example.org", stack: "webapp" }),
			publicHostname({
				hostname: "open.example.org",
				stack: "blog",
				access: { mode: "public" },
			}),
		]);
		const user = userEvent.setup();
		const { router } = renderAt("/settings/cloudflare");
		await screen.findByText("web.example.org");
		const table = screen.getByRole("table");
		expect(within(table).getByText("web.example.org")).toBeTruthy();
		expect(within(table).getByText("no login")).toBeTruthy();
		expect(screen.getByText("Read-only")).toBeTruthy();
		await user.click(within(table).getByText("web.example.org"));
		await waitFor(() =>
			expect(router.state.location.pathname).toBe("/docker/webapp/publishing"),
		);
	});

	it("hostnames mirror shows a machine name with its own target and links to its Publishing tab", async () => {
		mocks.hostnames.mockResolvedValue([
			publicHostname({
				hostname: "ha.example.org",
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
			}),
		]);
		const user = userEvent.setup();
		const { router } = renderAt("/settings/cloudflare");
		await screen.findByText("ha.example.org");
		const table = screen.getByRole("table");
		expect(within(table).getByText("10.0.0.41:8123 http")).toBeTruthy();
		expect(within(table).getByText("Machine dev-debian-01")).toBeTruthy();
		await user.click(within(table).getByText("ha.example.org"));
		await waitFor(() =>
			expect(router.state.location.pathname).toBe(
				"/machines/dev-debian-01/publishing",
			),
		);
	});

	it("hostnames mirror shows a machine name whose machine is not found, with a Remove button that asks first and needs a confirmation", async () => {
		const orphan = publicHostname({
			hostname: "ha.example.org",
			stack: null,
			machine: null,
			orphan: true,
			service: "",
			port: 1,
		});
		mocks.hostnames.mockResolvedValueOnce([orphan]).mockResolvedValue([]);
		mocks.removeOrphan
			.mockRejectedValueOnce(confirmRequiredError())
			.mockResolvedValue({ ok: true });
		const user = userEvent.setup();
		const { router } = renderAt("/settings/cloudflare");
		await screen.findByText("ha.example.org");
		const table = screen.getByRole("table");
		expect(within(table).getByText("machine not found")).toBeTruthy();
		expect(table.textContent).not.toContain("Machine null");
		// no owner to open: the row does not navigate
		await user.click(within(table).getByText("ha.example.org"));
		expect(router.state.location.pathname).toBe("/settings/cloudflare");
		await user.click(within(table).getByRole("button", { name: "Remove" }));
		const dialog = await screen.findByRole("dialog");
		expect(dialog.textContent).toContain("ha.example.org");
		expect(mocks.removeOrphan).not.toHaveBeenCalled();
		await user.click(
			within(dialog).getByRole("button", { name: "Remove address" }),
		);
		expect(
			await screen.findByRole("heading", { name: "Confirm it's you" }),
		).toBeTruthy();
		await user.type(screen.getByLabelText(/Password/), "pw");
		await user.click(
			screen.getByRole("button", { name: /Confirm|Continue|Sign/ }),
		);
		await waitFor(() => expect(mocks.removeOrphan).toHaveBeenCalledTimes(2));
		expect(mocks.removeOrphan).toHaveBeenLastCalledWith({ id: orphan.id });
		await waitFor(() =>
			expect(screen.queryByText("ha.example.org")).toBeNull(),
		);
	});

	it("hostnames mirror offers no Remove for a stack name or a machine name that has its machine", async () => {
		mocks.hostnames.mockResolvedValue([
			publicHostname({ hostname: "web.example.org", stack: "webapp" }),
			publicHostname({
				hostname: "ha.example.org",
				stack: null,
				machine: "dev-debian-01",
				service: "",
				port: 1,
			}),
		]);
		renderAt("/settings/cloudflare");
		await screen.findByText("ha.example.org");
		const table = screen.getByRole("table");
		expect(within(table).queryByRole("button", { name: "Remove" })).toBeNull();
		expect(within(table).queryByText("machine not found")).toBeNull();
	});

	it("shows the generated ingress on request", async () => {
		mocks.config.mockResolvedValue({
			ingress: [
				{ hostname: "web.example.org", service: "http://127.0.0.1:8444" },
			],
		});
		const user = userEvent.setup();
		renderAt("/settings/cloudflare");
		await user.click(
			await screen.findByRole("button", { name: "Show generated ingress" }),
		);
		expect(
			await screen.findByText(
				"Tunnel ingress (managed by neod through the Cloudflare API)",
			),
		).toBeTruthy();
		expect(screen.getByText(/web\.example\.org/)).toBeTruthy();
	});

	it("maintenance re-checks the token and reconciles", async () => {
		mocks.recheck.mockResolvedValue(status());
		mocks.reconcile.mockResolvedValue({ ok: true });
		const user = userEvent.setup();
		renderAt("/settings/cloudflare");
		await user.click(
			await screen.findByRole("button", { name: "Check token" }),
		);
		await waitFor(() => expect(mocks.recheck).toHaveBeenCalledTimes(1));
		await user.click(screen.getByRole("button", { name: "Reconcile now" }));
		await waitFor(() => expect(mocks.reconcile).toHaveBeenCalledTimes(1));
	});

	it("the Health card lists the findings of the status, Re-check asks the server, and the page stays axe clean", async () => {
		mocks.status.mockResolvedValue(
			status({
				health: {
					checkedAt: Date.UTC(2026, 10, 4, 12, 30),
					findings: [
						{
							id: "access.foreign-app|web.example.org|x",
							code: "access.foreign-app",
							severity: "error",
							hostnameId: "h-web",
							hostname: "web.example.org",
							title: "A foreign Access application guards this name",
							message:
								"An Access application that is not neod's guards web.example.org.",
							action:
								"Delete or rename that application in Cloudflare Zero Trust.",
							fix: null,
						},
					],
				},
			}),
		);
		mocks.healthCheck.mockResolvedValue(null);
		const user = userEvent.setup();
		const { container } = renderAt("/settings/cloudflare");
		expect(
			await screen.findByText("A foreign Access application guards this name"),
		).toBeTruthy();
		expect(screen.getByText(/Delete or rename that application/)).toBeTruthy();
		await user.click(screen.getByRole("button", { name: "Re-check" }));
		await waitFor(() => expect(mocks.healthCheck).toHaveBeenCalledTimes(1));
		expect((await axe(container)).violations).toEqual([]);
	});

	it("a public name left behind a switched off sign-in from outside can be taken down", async () => {
		mocks.outside.mockResolvedValue({
			name: "signin.example.com",
			broken: null,
			apps: [],
		});
		const user = userEvent.setup();
		renderAt("/settings/cloudflare");
		await user.click(await screen.findByRole("button", { name: "Take down" }));
		const dialog = await screen.findByRole("dialog");
		await user.click(
			within(dialog).getByRole("button", { name: "Take down" }),
		);
		await waitFor(() => expect(mocks.takeDown).toHaveBeenCalled());
		expect(await screen.findByText("The sign-in page is down")).toBeTruthy();
	});

	it("with the sign-in from outside switched on the page says nothing of it", async () => {
		mocks.features.mockResolvedValue([
			"home",
			"settings",
			"docker",
			"docker.tunnel",
			"gateway",
			"app-login",
			"app-login.provider",
		]);
		renderAt("/settings/cloudflare");
		expect(
			await screen.findByRole("heading", { name: "Connection" }),
		).toBeTruthy();
		expect(mocks.outside).not.toHaveBeenCalled();
	});

	it("the section is absent without docker.tunnel", async () => {
		mocks.features.mockResolvedValue([
			"home",
			"settings",
			"settings.network",
			"docker",
		]);
		renderAt("/settings", <SettingsTabs current="signin" />);
		expect(await screen.findByRole("tab", { name: "Tailscale" })).toBeTruthy();
		expect(screen.queryByRole("tab", { name: "Cloudflare" })).toBeNull();
	});

	it("the tab strip has the Cloudflare section with docker.tunnel", async () => {
		mocks.features.mockResolvedValue([
			"home",
			"settings",
			"settings.network",
			"docker",
			"docker.tunnel",
		]);
		renderAt("/settings", <SettingsTabs current="signin" />);
		expect(await screen.findByRole("tab", { name: "Cloudflare" })).toBeTruthy();
	});

	it("the page itself leaves for the first page without docker.tunnel and asks nothing of Cloudflare", async () => {
		mocks.features.mockResolvedValue(["home", "settings"]);
		renderAt("/settings/cloudflare");
		expect(await screen.findByText("first page")).toBeTruthy();
		expect(mocks.status).not.toHaveBeenCalled();
	});

	it("the phone list has a Cloudflare row only with docker.tunnel", async () => {
		mockViewport(false);
		renderAt("/settings", <SettingsPage />);
		expect(
			await screen.findByText("Tunnel, API token, public addresses"),
		).toBeTruthy();
	});

	describe("login methods", () => {
		const group = async () =>
			within(
				await screen.findByRole("group", { name: "Default login methods" }),
			);

		it("lists the live providers with their types, ticks the default and drops the Google/GitHub badges", async () => {
			renderAt("/settings/cloudflare");
			const methods = await group();
			expect(methods.getByLabelText(/Authentik/)).toBeTruthy();
			expect(methods.getByText("OpenID Connect")).toBeTruthy();
			expect(methods.getAllByText("Microsoft Entra ID").length).toBe(2);
			expect(methods.getAllByText("One-time PIN").length).toBe(2);
			expect(
				(
					methods.getByRole("checkbox", {
						name: /One-time PIN/,
					}) as HTMLInputElement
				).checked,
			).toBe(true);
			expect(
				(
					methods.getByRole("checkbox", {
						name: /Authentik/,
					}) as HTMLInputElement
				).checked,
			).toBe(false);
			expect(screen.queryByText(/Google: not configured/)).toBeNull();
			expect(screen.queryByText(/GitHub: not configured/)).toBeNull();
			expect(document.body.textContent).not.toContain("are not built");
			expect(document.body.textContent).toContain(
				"e-mail claim must be present",
			);
		});

		it("saves the chosen default through the confirm step", async () => {
			mocks.setDefault
				.mockRejectedValueOnce(confirmRequiredError())
				.mockResolvedValue({ status: status(), failed: [] });
			const user = userEvent.setup();
			renderAt("/settings/cloudflare");
			const methods = await group();
			await user.click(methods.getByRole("checkbox", { name: /Authentik/ }));
			await user.click(methods.getByRole("checkbox", { name: /One-time PIN/ }));
			await user.click(
				screen.getByRole("button", { name: "Save login methods" }),
			);
			await screen.findByRole("heading", { name: "Confirm it's you" });
			await user.type(screen.getByLabelText(/Password/), "pw");
			await user.click(
				screen.getByRole("button", { name: /Confirm|Continue|Sign/ }),
			);
			await waitFor(() => expect(mocks.setDefault).toHaveBeenCalledTimes(2));
			expect(mocks.setDefault).toHaveBeenLastCalledWith({ idpIds: ["ak-id"] });
		});

		it("Refresh asks Cloudflare again", async () => {
			const user = userEvent.setup();
			renderAt("/settings/cloudflare");
			await group();
			expect(mocks.providers).toHaveBeenCalledTimes(1);
			mocks.providers.mockResolvedValue({
				...PROVIDERS,
				providers: [
					...PROVIDERS.providers,
					{ id: "gh-id", name: "Work GitHub", type: "github" },
				],
			});
			await user.click(screen.getByRole("button", { name: "Refresh" }));
			expect(await screen.findByLabelText(/Work GitHub/)).toBeTruthy();
			expect(mocks.providers).toHaveBeenCalledTimes(2);
		});

		it("an account without login methods says where to add one", async () => {
			mocks.providers.mockResolvedValue({ providers: [], checkedAt: 1 });
			renderAt("/settings/cloudflare");
			expect(
				await screen.findByText(
					"This Cloudflare account has no login methods yet",
				),
			).toBeTruthy();
			expect(document.body.textContent).toContain(
				"Zero Trust > Settings > Authentication > Login methods",
			);
			expect(
				(
					screen.getByRole("button", {
						name: "Save login methods",
					}) as HTMLButtonElement
				).disabled,
			).toBe(true);
		});

		it("a token that cannot read them shows Cloudflare's reason and the permission", async () => {
			mocks.providers.mockRejectedValue(
				trpcError(
					"The Cloudflare token lacks the Access permission",
					"FORBIDDEN",
				),
			);
			renderAt("/settings/cloudflare");
			const banner = (
				await screen.findByText("Could not read the login methods")
			).closest(".banner") as HTMLElement;
			expect(banner.textContent).toContain("lacks the Access permission");
			expect(banner.textContent).toContain(
				"Account > Access: Organizations, Identity Providers, and Groups: Read",
			);
		});

		it("a chosen provider that vanished is flagged, stays untickable and blocks saving", async () => {
			mocks.providers.mockResolvedValue({
				...PROVIDERS,
				providers: PROVIDERS.providers.filter((p) => p.id !== "otp-id"),
			});
			const user = userEvent.setup();
			renderAt("/settings/cloudflare");
			expect(
				await screen.findByText("A chosen login method is gone"),
			).toBeTruthy();
			const save = screen.getByRole("button", {
				name: "Save login methods",
			}) as HTMLButtonElement;
			expect(save.disabled).toBe(true);
			const methods = await group();
			await user.click(methods.getByRole("checkbox", { name: /One-time PIN/ }));
			await user.click(methods.getByRole("checkbox", { name: /Authentik/ }));
			expect(save.disabled).toBe(false);
		});

		it("names that could not be updated are listed after saving", async () => {
			// The server answers with the NEW default, and so does the status that is read after the save: the card must not
			// be remounted (that would lose the list of names).
			const base = status();
			const saved = status({
				access: {
					...base.access,
					idps: { ...base.access.idps, defaultIds: ["otp-id", "ak-id"] },
				},
			});
			mocks.setDefault.mockImplementation(async () => {
				mocks.status.mockResolvedValue(saved);
				return {
					status: saved,
					failed: [
						{ hostname: "blog.example.org", message: "Cloudflare: boom" },
					],
				};
			});
			const user = userEvent.setup();
			renderAt("/settings/cloudflare");
			const methods = await group();
			await user.click(methods.getByRole("checkbox", { name: /Authentik/ }));
			await user.click(
				screen.getByRole("button", { name: "Save login methods" }),
			);
			expect(
				await screen.findByText("Some names were not updated"),
			).toBeTruthy();
			await waitFor(() =>
				expect(mocks.status.mock.calls.length).toBeGreaterThanOrEqual(2),
			);
			// the refreshed status is in, the card still shows the names and the ticks follow the saved default
			await new Promise((r) => setTimeout(r, 50));
			expect(screen.getByText("Some names were not updated")).toBeTruthy();
			expect(document.body.textContent).toContain(
				"blog.example.org: Cloudflare: boom",
			);
			expect(
				(
					(await group()).getByRole("checkbox", {
						name: /Authentik/,
					}) as HTMLInputElement
				).checked,
			).toBe(true);
		});

		it("the panel can be published with its own methods while no default is chosen", async () => {
			const base = status();
			mocks.status.mockResolvedValue(
				status({
					access: {
						...base.access,
						idps: { ...base.access.idps, defaultIds: [], chosen: false },
					},
					panel: {
						...base.panel,
						gate: { ok: false, reason: PANEL_GATE_NO_LOGIN_METHODS },
					},
				}),
			);
			mocks.panel.mockResolvedValue(status());
			const user = userEvent.setup();
			renderAt("/settings/cloudflare");
			const panel = within(
				await screen.findByRole("region", { name: "Panel publishing" }),
			);
			const publish = await panel.findByRole("button", {
				name: "Publish the panel…",
			});
			expect((publish as HTMLButtonElement).disabled).toBe(true);
			await user.click(
				panel.getByRole("radio", { name: "Choose for this name" }),
			);
			const own = within(
				await panel.findByRole("group", {
					name: "Login methods for this name",
				}),
			);
			await user.click(own.getByRole("checkbox", { name: /Authentik/ }));
			expect((publish as HTMLButtonElement).disabled).toBe(false);
			expect(panel.queryByText("Not possible yet")).toBeNull();
		});

		it("the panel can choose its own methods or follow the default", async () => {
			mocks.panel.mockResolvedValue(status());
			const user = userEvent.setup();
			renderAt("/settings/cloudflare");
			const panel = within(
				await screen.findByRole("region", { name: "Panel publishing" }),
			);
			expect(
				(
					panel.getByRole("radio", {
						name: /Use the default/,
					}) as HTMLInputElement
				).checked,
			).toBe(true);
			expect(
				panel.getByRole("radio", { name: /Use the default \(One-time PIN\)/ }),
			).toBeTruthy();
			await user.click(
				panel.getByRole("radio", { name: "Choose for this name" }),
			);
			const own = within(
				await panel.findByRole("group", {
					name: "Login methods for this name",
				}),
			);
			await user.click(
				own.getByRole("checkbox", { name: /Microsoft Entra ID/ }),
			);
			await user.click(own.getByRole("checkbox", { name: /One-time PIN/ }));
			await user.click(
				panel.getByRole("button", { name: "Publish the panel…" }),
			);
			const dialog = await screen.findByRole("dialog");
			await user.click(
				within(dialog).getByRole("button", { name: "Publish panel" }),
			);
			await waitFor(() =>
				expect(mocks.panel).toHaveBeenCalledWith({
					enabled: true,
					label: "dev-host",
					zone: "example.org",
					emails: ["me@example.org"],
					idpIds: ["entra-id"],
				}),
			);
		});

		it("shows the effective methods of a published panel", async () => {
			mocks.status.mockResolvedValue(
				status({
					panel: {
						hostname: "dev-host.example.org",
						idpIds: ["ak-id"],
						label: "dev-host",
						emails: ["me@example.org"],
						enabled: true,
						gate: { ok: true, reason: null },
					},
				}),
			);
			renderAt("/settings/cloudflare");
			expect(
				await screen.findByText(/Authentik\. Unpublish the panel/),
			).toBeTruthy();
		});

		it("the hostnames list shows the login methods a name accepts", async () => {
			mocks.hostnames.mockResolvedValue([
				publicHostname({
					hostname: "web.example.org",
					access: {
						mode: "access",
						emails: ["me@example.org"],
						idpIds: ["entra-id"],
					},
				}),
				publicHostname({
					hostname: "wiki.example.org",
					access: { mode: "access", emails: ["me@example.org"] },
				}),
			]);
			renderAt("/settings/cloudflare");
			expect(
				await screen.findByText(/sign in with Microsoft Entra ID$/),
			).toBeTruthy();
			expect(
				screen.getByText(/sign in with One-time PIN \(default\)$/),
			).toBeTruthy();
		});

		it("is axe clean with the login methods listed, an empty account and an error", async () => {
			const { container, unmount } = renderAt("/settings/cloudflare");
			await group();
			expect((await axe(container)).violations).toEqual([]);
			unmount();
			mocks.providers.mockResolvedValue({ providers: [], checkedAt: 1 });
			const empty = renderAt("/settings/cloudflare");
			await screen.findByText(
				"This Cloudflare account has no login methods yet",
			);
			expect((await axe(empty.container)).violations).toEqual([]);
			empty.unmount();
			mocks.providers.mockRejectedValue(trpcError("nope", "FORBIDDEN"));
			const failing = renderAt("/settings/cloudflare");
			await screen.findByText("Could not read the login methods");
			expect((await axe(failing.container)).violations).toEqual([]);
		});
	});

	it("is axe clean", async () => {
		mocks.hostnames.mockResolvedValue([
			publicHostname({ hostname: "web.example.org" }),
		]);
		const { container } = renderAt("/settings/cloudflare");
		await screen.findByText("•••• 0123");
		await screen.findByText("web.example.org");
		expect((await axe(container)).violations).toEqual([]);
	});
});
