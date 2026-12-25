import type { ApiTokenCallView, ApiTokenView } from "@neo/shared";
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
import { confirmRequiredError, trpcError } from "@/test/errors";
import { mockViewport } from "@/test/media";
import { ApiTokensSection } from "./ApiTokensSection";

const api = vi.hoisted(() => ({
	auth: { confirm: { mutate: vi.fn() } },
	features: { list: { query: vi.fn() } },
	network: { gateway: { status: { query: vi.fn() } } },
	totp: { status: { query: vi.fn() } },
	apiTokens: {
		list: { query: vi.fn() },
		create: { mutate: vi.fn() },
		revoke: { mutate: vi.fn() },
		calls: { query: vi.fn() },
	},
}));
vi.mock("@/lib/trpc", () => ({ trpcClient: api }));

const DAY = 86_400_000;
const NOW = Date.now();
const TOKEN = `neo_${"a".repeat(52)}`;

const base: ApiTokenView = {
	id: "t1",
	name: "mac",
	kind: "mcp",
	prefix: "abcd2345",
	ceiling: "control",
	allowShell: false,
	expiresAt: NOW + 30 * DAY,
	createdAt: NOW - DAY,
	lastUsedAt: NOW - 3_600_000,
	lastSource: "192.168.1.5",
	revokedAt: null,
	state: "active",
};
const shellToken: ApiTokenView = {
	...base,
	id: "t2",
	name: "ci",
	prefix: "zzzz9999",
	ceiling: "always",
	allowShell: true,
	expiresAt: null,
	lastUsedAt: null,
	lastSource: null,
};
const expired: ApiTokenView = {
	...base,
	id: "t3",
	name: "old",
	prefix: "eeee1111",
	ceiling: "read",
	expiresAt: NOW - DAY,
	state: "expired",
};
const revoked: ApiTokenView = {
	...base,
	id: "t4",
	name: "gone",
	prefix: "rrrr2222",
	ceiling: "safe",
	revokedAt: NOW - DAY,
	state: "revoked",
};

const call = (
	n: number,
	over: Partial<ApiTokenCallView> = {},
): ApiTokenCallView => ({
	id: n,
	at: NOW - n * 60_000,
	tool: `tool_${n}`,
	summary: `tool_${n} web`,
	outcome: "ran",
	reason: null,
	source: "192.168.1.5",
	...over,
});

function renderPage() {
	const root = createRootRoute();
	const routeTree = root.addChildren([
		createRoute({
			getParentRoute: () => root,
			path: "/settings/keys",
			component: ApiTokensSection,
		}),
	]);
	const router = createRouter({
		routeTree,
		history: createMemoryHistory({ initialEntries: ["/settings/keys"] }),
	});
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
	});
	return render(
		<QueryClientProvider client={client}>
			<ToastProvider>
				<ConfirmProvider>
					<RouterProvider router={router} />
				</ConfirmProvider>
			</ToastProvider>
		</QueryClientProvider>,
	);
}

const dialog = () => within(screen.getByRole("dialog"));
/** The radio card of a ceiling; its name is the label followed by the summary line. */
const ceilingCard = (label: string) =>
	dialog().getByRole("radio", { name: new RegExp(`^${label}`) });

beforeEach(() => {
	api.features.list.query
		.mockReset()
		.mockResolvedValue(["assistant", "gateway"]);
	api.network.gateway.status.query.mockReset().mockResolvedValue({
		panelUrl: "https://neo.lab.example.org",
		certificate: { state: "valid" },
	});
	api.apiTokens.list.query
		.mockReset()
		.mockResolvedValue([base, shellToken, expired, revoked]);
	api.apiTokens.create.mutate
		.mockReset()
		.mockResolvedValue({ id: "t9", token: TOKEN });
	api.apiTokens.revoke.mutate.mockReset().mockResolvedValue({ ok: true });
	api.apiTokens.calls.query.mockReset().mockResolvedValue([]);
	api.auth.confirm.mutate.mockReset().mockResolvedValue({ csrfToken: "fresh" });
	api.totp.status.query.mockReset().mockResolvedValue({
		enabled: false,
		recoveryCodesRemaining: 0,
	});
});

describe.each([
	["desktop", true],
	["phone", false],
])("Settings > Keys & tokens > API tokens on the %s", (_shell, desktop) => {
	beforeEach(() => mockViewport(desktop));
	// A menu is a popover with menu items on the desktop and an action sheet of plain buttons on the phone.
	const menuRole = desktop ? "menuitem" : "button";

	it("lists the tokens with ceiling, shell, expiry, last use and the state of each", async () => {
		renderPage();
		expect(await screen.findByText("mac")).toBeTruthy();
		for (const name of ["ci", "old", "gone"])
			expect(screen.getAllByText(name).length).toBeGreaterThan(0);
		expect(screen.getAllByText(/neo_abcd2345…/).length).toBeGreaterThan(0);
		expect(screen.getAllByText(/neo_zzzz9999…/).length).toBeGreaterThan(0);
		for (const ceiling of ["Control", "Always", "Read", "Safe"])
			expect(screen.getAllByText(new RegExp(ceiling)).length).toBeGreaterThan(
				0,
			);
		expect(screen.getAllByText("Expired").length).toBeGreaterThan(0);
		expect(screen.getAllByText("Revoked").length).toBeGreaterThan(0);
		expect(screen.getAllByText(/Never/).length).toBeGreaterThan(0);
		expect(screen.getAllByText(/192\.168\.1\.5/).length).toBeGreaterThan(0);
		expect(screen.getAllByText(/1 hour ago/).length).toBeGreaterThan(0);
	});

	it("says so when there are no tokens", async () => {
		api.apiTokens.list.query.mockResolvedValue([]);
		renderPage();
		expect(await screen.findByText("No API tokens")).toBeTruthy();
		expect(screen.getByRole("button", { name: "New token" })).toBeTruthy();
	});

	it("shows the server's message when the list cannot be loaded", async () => {
		api.apiTokens.list.query.mockRejectedValue(new Error("Database is busy"));
		renderPage();
		expect(await screen.findByText("Database is busy")).toBeTruthy();
	});

	it("is axe clean", async () => {
		const { container } = renderPage();
		await screen.findByText("mac");
		expect((await axe(container)).violations).toEqual([]);
	});

	it("has an axe clean create dialog, before and after the token is made", async () => {
		const user = userEvent.setup();
		renderPage();
		await user.click(await screen.findByRole("button", { name: "New token" }));
		await user.type(dialog().getByLabelText("Name"), "laptop");
		expect((await axe(screen.getByRole("dialog"))).violations).toEqual([]);
		await user.click(dialog().getByRole("button", { name: "Create token" }));
		await screen.findByDisplayValue(TOKEN);
		expect((await axe(screen.getByRole("dialog"))).violations).toEqual([]);
	});

	it("creates a token, shows it and the command once, and forgets it when the dialog closes", async () => {
		const user = userEvent.setup();
		renderPage();
		await screen.findByText("mac");
		await user.click(screen.getByRole("button", { name: "New token" }));
		const form = dialog();
		await user.type(form.getByLabelText("Name"), "laptop");
		await user.click(form.getByRole("button", { name: "Create token" }));

		expect(api.apiTokens.create.mutate).toHaveBeenCalledWith({
			name: "laptop",
			kind: "mcp",
			ceiling: "read",
			allowShell: false,
			lifetime: "90d",
		});
		const tokenField = await screen.findByDisplayValue(TOKEN);
		expect((tokenField as HTMLInputElement).readOnly).toBe(true);
		expect(
			screen.getByDisplayValue(
				`claude mcp add --transport http neod https://neo.lab.example.org/mcp --header "Authorization: Bearer ${TOKEN}"`,
			),
		).toBeTruthy();
		expect(screen.getByText("This token is shown only once.")).toBeTruthy();
		expect(screen.getByRole("button", { name: "Copy Token" })).toBeTruthy();
		expect(screen.getByRole("button", { name: "Copy Command" })).toBeTruthy();

		await user.click(screen.getByRole("button", { name: "Done" }));
		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
		expect(screen.queryByDisplayValue(TOKEN)).toBeNull();
		expect(document.body.textContent).not.toContain(TOKEN);
		// the list is read again
		expect(api.apiTokens.list.query).toHaveBeenCalledTimes(2);
		// a new dialog starts empty
		await user.click(screen.getByRole("button", { name: "New token" }));
		expect((dialog().getByLabelText("Name") as HTMLInputElement).value).toBe(
			"",
		);
		expect(screen.queryByDisplayValue(TOKEN)).toBeNull();
	});

	const TUNNEL_NOTE =
		"Use the panel's LAN or Tailscale name; the tunnel name does not serve /mcp.";
	const createOne = async (user: ReturnType<typeof userEvent.setup>) => {
		await screen.findByText("mac");
		await user.click(screen.getByRole("button", { name: "New token" }));
		await user.type(dialog().getByLabelText("Name"), "laptop");
		await user.click(dialog().getByRole("button", { name: "Create token" }));
		await screen.findByDisplayValue(TOKEN);
	};

	it("the command names the panel's internal name when the gateway knows it, not the address the page was opened on (review m-2)", async () => {
		const user = userEvent.setup();
		renderPage();
		await createOne(user);
		expect(
			screen.getByDisplayValue(
				`claude mcp add --transport http neod https://neo.lab.example.org/mcp --header "Authorization: Bearer ${TOKEN}"`,
			),
		).toBeTruthy();
		expect(screen.queryByText(TUNNEL_NOTE, { exact: false })).toBeNull();
	});

	it("when the web cannot know the internal name, the command uses this address and the dialog says which name to use (review m-2)", async () => {
		api.features.list.query.mockResolvedValue(["assistant"]);
		api.network.gateway.status.query.mockResolvedValue({
			panelUrl: null,
			certificate: { state: "valid" },
		});
		const user = userEvent.setup();
		renderPage();
		await createOne(user);
		expect(
			screen.getByDisplayValue(
				`claude mcp add --transport http neod https://${window.location.host}/mcp --header "Authorization: Bearer ${TOKEN}"`,
			),
		).toBeTruthy();
		expect(screen.getByText(TUNNEL_NOTE, { exact: false })).toBeTruthy();
	});

	it("asks for a name and sends nothing without one", async () => {
		const user = userEvent.setup();
		renderPage();
		await user.click(await screen.findByRole("button", { name: "New token" }));
		await user.click(dialog().getByRole("button", { name: "Create token" }));
		expect(await dialog().findByText("Give the token a name.")).toBeTruthy();
		expect(api.apiTokens.create.mutate).not.toHaveBeenCalled();
	});

	it("offers the default ceiling Read as radio cards and a lifetime of 90 days, with a line of help per ceiling", async () => {
		const user = userEvent.setup();
		renderPage();
		await user.click(await screen.findByRole("button", { name: "New token" }));
		const form = dialog();
		expect(form.getAllByRole("radio")).toHaveLength(4);
		expect((ceilingCard("Read") as HTMLInputElement).checked).toBe(true);
		expect((ceilingCard("Control") as HTMLInputElement).checked).toBe(false);
		expect((form.getByLabelText("Lifetime") as HTMLSelectElement).value).toBe(
			"90d",
		);
		expect(form.getByText(/only looks/i)).toBeTruthy();
		await user.click(ceilingCard("Control"));
		expect((ceilingCard("Control") as HTMLInputElement).checked).toBe(true);
		expect(form.getByText(/deploys, starts and stops stacks/i)).toBeTruthy();
	});

	it("puts the focus on the name when a token is made without one", async () => {
		const user = userEvent.setup();
		renderPage();
		await user.click(await screen.findByRole("button", { name: "New token" }));
		await user.click(dialog().getByRole("button", { name: "Create token" }));
		expect(document.activeElement).toBe(dialog().getByLabelText("Name"));
	});

	it("shows a banner, and keeps the page, when the Assistant feature is off (review m-3)", async () => {
		api.features.list.query.mockResolvedValue(["activity"]);
		renderPage();
		expect(
			await screen.findByText("/mcp is served only while the Assistant is on."),
		).toBeTruthy();
		// the tokens stay reachable: revoke and the expiry notices link here
		expect(await screen.findByText("mac")).toBeTruthy();
		expect(screen.getByRole("button", { name: "New token" })).toBeTruthy();
	});

	it("shows no such banner while the Assistant feature is on", async () => {
		renderPage();
		await screen.findByText("mac");
		await waitFor(() => expect(api.features.list.query).toHaveBeenCalled());
		expect(
			screen.queryByText("/mcp is served only while the Assistant is on."),
		).toBeNull();
	});

	it("the page says a token's calls need a live sign-in on any network, not a login of the last 12 hours", async () => {
		const user = userEvent.setup();
		renderPage();
		expect(
			await screen.findByText(
				/calls work only while you are signed in to neod, on any network/i,
			),
		).toBeTruthy();
		await user.click(screen.getByRole("button", { name: "New token" }));
		const form = dialog();
		await user.click(ceilingCard("Control"));
		expect(
			form.getByText(/signed in to neod, on any network, at that moment/i),
		).toBeTruthy();
		expect(document.body.textContent).not.toMatch(/12 hours|12 h\b/i);
	});

	it("the help of each ceiling says what the server's token classes do (deploy, start and stop are Control, with the live-session rule)", async () => {
		const user = userEvent.setup();
		renderPage();
		await user.click(await screen.findByRole("button", { name: "New token" }));
		const form = dialog();
		await user.click(ceilingCard("Safe"));
		expect(
			form.getByText(
				/creates and edits.*cannot deploy, start, stop, remove or expose anything.*deploy by itself/i,
			),
		).toBeTruthy();
		await user.click(ceilingCard("Control"));
		expect(
			form.getByText(
				/deploys, starts and stops.*machines.*builds images.*reverts snapshots.*deploy by polling.*branch.*removes private names.*custom apps.*changes a private name.*serves custom apps.*need no neod sign-in.*sets variables of a stack that deploys by itself.*signed in to neod, on any network/i,
			),
		).toBeTruthy();
		// review m-14: a deployed container can open its own tunnel to the internet
		expect(
			form.getByText(
				/deployed container runs any code with network access.*own tunnels to the internet/i,
			),
		).toBeTruthy();
		await user.click(ceilingCard("Always"));
		expect(
			form.getByText(
				/deletes, prunes and makes things public.*webhook.*public name.*private name.*whole listener/i,
			),
		).toBeTruthy();
	});

	it("disables Allow shell with a hint for the Read and Safe ceilings, and enables it for Control and Always", async () => {
		const user = userEvent.setup();
		renderPage();
		await user.click(await screen.findByRole("button", { name: "New token" }));
		const form = dialog();
		const shell = () => form.getByLabelText("Allow shell") as HTMLInputElement;
		// the default ceiling is Read: no shell until the ceiling rises
		expect(shell().disabled).toBe(true);
		await user.click(ceilingCard("Control"));
		expect(shell().disabled).toBe(false);
		expect(
			form.getByText(
				"Lets Claude run commands on the host and in machines, and read and write files inside machines.",
			),
		).toBeTruthy();
		await user.click(shell());
		expect(shell().checked).toBe(true);
		await user.click(ceilingCard("Safe"));
		expect(shell().disabled).toBe(true);
		expect(shell().checked).toBe(false);
		expect(form.getByText("Needs Control or Always")).toBeTruthy();
		await user.click(ceilingCard("Read"));
		expect(shell().disabled).toBe(true);
		await user.click(ceilingCard("Always"));
		expect(shell().disabled).toBe(false);
		expect(form.queryByText("Needs Control or Always")).toBeNull();
	});

	it("sends the chosen ceiling, the shell switch and the lifetime", async () => {
		const user = userEvent.setup();
		renderPage();
		await user.click(await screen.findByRole("button", { name: "New token" }));
		const form = dialog();
		await user.type(form.getByLabelText("Name"), "builder");
		await user.click(ceilingCard("Always"));
		await user.click(form.getByLabelText("Allow shell"));
		await user.selectOptions(form.getByLabelText("Lifetime"), "none");
		await user.click(form.getByRole("button", { name: "Create token" }));
		expect(api.apiTokens.create.mutate).toHaveBeenCalledWith({
			name: "builder",
			kind: "mcp",
			ceiling: "always",
			allowShell: true,
			lifetime: "none",
		});
	});

	it("keeps the dialog open and shows the server's refusal", async () => {
		const user = userEvent.setup();
		api.apiTokens.create.mutate.mockRejectedValue(
			trpcError("A token with this name exists.", "CONFLICT"),
		);
		renderPage();
		await user.click(await screen.findByRole("button", { name: "New token" }));
		await user.type(dialog().getByLabelText("Name"), "mac");
		await user.click(dialog().getByRole("button", { name: "Create token" }));
		expect(
			await dialog().findByText("A token with this name exists."),
		).toBeTruthy();
		expect(screen.queryByText("This token is shown only once.")).toBeNull();
	});

	it("opens the sign-in dialog when the server asks for a confirmation, then creates the token", async () => {
		const user = userEvent.setup();
		api.apiTokens.create.mutate
			.mockRejectedValueOnce(confirmRequiredError())
			.mockResolvedValueOnce({ id: "t9", token: TOKEN });
		renderPage();
		await user.click(await screen.findByRole("button", { name: "New token" }));
		await user.type(screen.getByLabelText("Name"), "laptop");
		await user.click(screen.getByRole("button", { name: "Create token" }));

		await user.type(await screen.findByLabelText("Password"), "pw");
		await user.click(screen.getByRole("button", { name: "Confirm" }));

		expect(await screen.findByDisplayValue(TOKEN)).toBeTruthy();
		expect(api.auth.confirm.mutate).toHaveBeenCalledWith({ password: "pw" });
		expect(api.apiTokens.create.mutate).toHaveBeenCalledTimes(2);
	});

	it("leaves the create dialog as it was, without an error, when the sign-in is cancelled", async () => {
		const user = userEvent.setup();
		api.apiTokens.create.mutate.mockRejectedValue(confirmRequiredError());
		renderPage();
		await user.click(await screen.findByRole("button", { name: "New token" }));
		await user.type(screen.getByLabelText("Name"), "laptop");
		await user.click(screen.getByRole("button", { name: "Create token" }));
		await user.click(await screen.findByRole("button", { name: "Cancel" }));
		await waitFor(() => expect(screen.queryByLabelText("Password")).toBeNull());
		expect(api.apiTokens.create.mutate).toHaveBeenCalledOnce();
		expect(screen.queryByText("Not created")).toBeNull();
		expect(dialog().getByRole("button", { name: "Create token" })).toBeTruthy();
	});

	it("asks before revoking, naming the token, and revokes it", async () => {
		const user = userEvent.setup();
		renderPage();
		await screen.findByText("mac");
		const rows = await screen.findAllByRole("button", {
			name: /^More actions for/,
		});
		// four rows: mac, ci, old, gone; the revoked one has no Revoke
		expect(rows).toHaveLength(4);
		await user.click(rows[0] as HTMLElement);
		await user.click(await screen.findByRole(menuRole, { name: /Revoke/ }));
		expect(dialog().getByText(/Revoke mac\?/)).toBeTruthy();
		expect(api.apiTokens.revoke.mutate).not.toHaveBeenCalled();
		await user.click(dialog().getByRole("button", { name: "Revoke token" }));
		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
		expect(api.apiTokens.revoke.mutate).toHaveBeenCalledWith({ id: "t1" });
		expect(api.apiTokens.list.query).toHaveBeenCalledTimes(2);
	});

	it("has no Revoke for a token that is revoked already", async () => {
		const user = userEvent.setup();
		renderPage();
		await screen.findByText("mac");
		const rows = await screen.findAllByRole("button", {
			name: /^More actions for/,
		});
		await user.click(rows[3] as HTMLElement);
		expect(
			await screen.findByRole(menuRole, { name: /View calls/ }),
		).toBeTruthy();
		expect(screen.queryByRole(menuRole, { name: /Revoke/ })).toBeNull();
	});

	it("asks for the sign-in again when revoking with an old login", async () => {
		const user = userEvent.setup();
		api.apiTokens.revoke.mutate
			.mockRejectedValueOnce(confirmRequiredError())
			.mockResolvedValueOnce({ ok: true });
		renderPage();
		await screen.findByText("mac");
		const rows = await screen.findAllByRole("button", {
			name: /^More actions for/,
		});
		await user.click(rows[0] as HTMLElement);
		await user.click(await screen.findByRole(menuRole, { name: /Revoke/ }));
		await user.click(dialog().getByRole("button", { name: "Revoke token" }));
		await user.type(await screen.findByLabelText("Password"), "pw");
		await user.click(screen.getByRole("button", { name: "Confirm" }));
		await waitFor(() =>
			expect(api.apiTokens.revoke.mutate).toHaveBeenCalledTimes(2),
		);
		expect(api.auth.confirm.mutate).toHaveBeenCalledWith({ password: "pw" });
	});

	it("shows the calls, newest first, with outcome, reason and source, and loads more", async () => {
		const user = userEvent.setup();
		const first = Array.from({ length: 50 }, (_, i) => call(i + 1));
		first[1] = call(2, {
			outcome: "refused",
			reason: "This token's ceiling is control; stack_delete needs always.",
			tool: "stack_delete",
		});
		first[2] = call(3, { outcome: "failed", reason: "Boom", source: null });
		api.apiTokens.calls.query
			.mockResolvedValueOnce(first)
			.mockResolvedValueOnce([call(51), call(52)]);
		renderPage();
		await screen.findByText("mac");
		const rows = await screen.findAllByRole("button", {
			name: /^More actions for/,
		});
		await user.click(rows[0] as HTMLElement);
		await user.click(await screen.findByRole(menuRole, { name: /View calls/ }));

		expect(await dialog().findByText("tool_1")).toBeTruthy();
		expect(api.apiTokens.calls.query).toHaveBeenCalledWith({
			id: "t1",
			limit: 50,
		});
		expect(dialog().getByText("stack_delete")).toBeTruthy();
		expect(dialog().getByText("Refused")).toBeTruthy();
		expect(dialog().getByText(/stack_delete needs always/)).toBeTruthy();
		expect(dialog().getByText("Failed")).toBeTruthy();
		expect(dialog().getByText("Boom")).toBeTruthy();
		expect(dialog().queryByText("tool_51")).toBeNull();

		await user.click(dialog().getByRole("button", { name: "Load more" }));
		expect(await dialog().findByText("tool_51")).toBeTruthy();
		expect(api.apiTokens.calls.query).toHaveBeenLastCalledWith({
			id: "t1",
			limit: 50,
			before: (first[49] as ApiTokenCallView).id,
		});
		// a short page is the end of the log
		expect(dialog().queryByRole("button", { name: "Load more" })).toBeNull();
	});

	it("says so when a token has no calls yet", async () => {
		const user = userEvent.setup();
		renderPage();
		await screen.findByText("mac");
		const rows = await screen.findAllByRole("button", {
			name: /^More actions for/,
		});
		await user.click(rows[0] as HTMLElement);
		await user.click(await screen.findByRole(menuRole, { name: /View calls/ }));
		expect(await dialog().findByText("No calls yet")).toBeTruthy();
		expect(dialog().queryByRole("button", { name: "Load more" })).toBeNull();
	});
});
