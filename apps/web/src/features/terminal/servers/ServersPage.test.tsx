import {
	hostKeyChangedText,
	PASSWORD_MESSAGE,
	PasswordRefusal,
	passwordRefusalText,
	type SshServerView,
} from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	createMemoryHistory,
	createRootRoute,
	createRouter,
	RouterProvider,
	useRouterState,
} from "@tanstack/react-router";
import {
	act,
	cleanup,
	fireEvent,
	render,
	screen,
	waitFor,
	within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { type ComponentType, Fragment, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "@/components/ui/toast";
import { ConfirmProvider } from "@/features/auth/ConfirmDialog";
import { AskingRouter } from "@/test/asking-router";
import { confirmRequiredError, trpcError } from "@/test/errors";
import { keptApp } from "@/test/kept-app";
import { mockViewport } from "@/test/media";
import {
	bastion,
	keySignIn,
	NOW,
	passwordSignIn,
	server,
} from "./fixtures.test.support";
import { ServersPage } from "./ServersPage";

const mocks = vi.hoisted(() => ({
	features: vi.fn(),
	list: vi.fn(),
	probe: vi.fn(),
	add: vi.fn(),
	update: vi.fn(),
	trustHostKey: vi.fn(),
	installKey: vi.fn(),
	chooseKey: vi.fn(),
	useKeyInstead: vi.fn(),
	test: vi.fn(),
	setPassword: vi.fn(),
	removePassword: vi.fn(),
	retryPassword: vi.fn(),
	remove: vi.fn(),
	sshKeys: vi.fn(),
	backups: vi.fn(),
	create: vi.fn(),
	confirm: vi.fn(),
	totpStatus: vi.fn(),
}));

vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		features: { list: { query: mocks.features } },
		auth: { confirm: { mutate: mocks.confirm } },
		totp: { status: { query: mocks.totpStatus } },
		sshKeys: { list: { query: mocks.sshKeys } },
		backups: { servers: { list: { query: mocks.backups } } },
		terminal: { sessions: { create: { mutate: mocks.create } } },
		sshServers: {
			list: { query: mocks.list },
			claude: {
				query: vi.fn(async () => ({
					on: false,
					left: false,
					check: null,
					listening: false,
					note: null,
				})),
			},
			probe: { mutate: mocks.probe },
			add: { mutate: mocks.add },
			update: { mutate: mocks.update },
			trustHostKey: { mutate: mocks.trustHostKey },
			installKey: { mutate: mocks.installKey },
			chooseKey: { mutate: mocks.chooseKey },
			useKeyInstead: { mutate: mocks.useKeyInstead },
			test: { mutate: mocks.test },
			setPassword: { mutate: mocks.setPassword },
			removePassword: { mutate: mocks.removePassword },
			retryPassword: { mutate: mocks.retryPassword },
			remove: { mutate: mocks.remove },
		},
	},
}));

const PLANTED = "pw-PLANTED-7f3a9c";
const FINGERPRINT = "SHA256:hosthosthosthosthosthosthosthosthosthost001";

const PROBE = {
	reachable: true,
	hostKey: { type: "ED25519", fingerprint: FINGERPRINT },
	authMethods: ["publickey", "password"],
	error: null,
};
const PASSED = {
	ok: true,
	stage: "done",
	tmux: true,
	sftp: true,
	system: "Linux 6.12.0",
	error: null,
} as const;

let queryClient: QueryClient;

function Page() {
	const search = useRouterState({
		select: (s) => s.location.search as { server?: string; add?: boolean },
	});
	return <ServersPage selected={search.server} add={search.add === true} />;
}

function renderPage(
	at = "/terminal/servers",
	Around: ComponentType<{ children: ReactNode }> = Fragment,
) {
	const root = createRootRoute({
		component: () => (
			<ToastProvider>
				<Around>
					<Page />
				</Around>
			</ToastProvider>
		),
	});
	const router = createRouter({
		routeTree: root,
		history: createMemoryHistory({ initialEntries: [at] }),
	});
	queryClient = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	render(
		<QueryClientProvider client={queryClient}>
			<ConfirmProvider>
				<RouterProvider router={router} />
			</ConfirmProvider>
		</QueryClientProvider>,
	);
	return router;
}

beforeEach(() => {
	vi.clearAllMocks();
	vi.useFakeTimers({ toFake: ["Date"], now: NOW });
	mockViewport(true);
	mocks.features.mockResolvedValue(["terminal", "terminal.servers"]);
	mocks.list.mockResolvedValue([]);
	mocks.probe.mockResolvedValue(PROBE);
	mocks.test.mockResolvedValue(PASSED);
	mocks.sshKeys.mockResolvedValue([{ name: "work-laptop" }]);
	mocks.backups.mockResolvedValue({
		servers: [
			{ name: "nas-01", address: "192.168.1.53", port: 2022, user: "backup" },
		],
	});
	mocks.totpStatus.mockResolvedValue({
		enabled: false,
		recoveryCodesRemaining: 0,
	});
	mocks.confirm.mockResolvedValue({ csrfToken: "fresh" });
});
afterEach(() => {
	cleanup();
	vi.useRealTimers();
	localStorage.clear();
	sessionStorage.clear();
});

const click = (name: string | RegExp) =>
	userEvent.click(screen.getByRole("button", { name }));
const type = (label: string | RegExp, value: string) =>
	userEvent.type(screen.getByLabelText(label), value);
const field = (label: string | RegExp) =>
	screen.getByLabelText(label) as HTMLInputElement;

/** Names of the mocked calls whose arguments held `secret`, once per call. */
const carriers = (secret: string) =>
	Object.entries(mocks).flatMap(([name, mock]) =>
		mock.mock.calls
			.filter((call) => JSON.stringify(call)?.includes(secret))
			.map(() => name),
	);

/** Everywhere a password must not be once its call has gone. */
function expectNowhere(secret: string, router: ReturnType<typeof renderPage>) {
	const queries = queryClient
		.getQueryCache()
		.getAll()
		.map((q) => [q.queryKey, q.state]);
	const mutations = queryClient
		.getMutationCache()
		.getAll()
		.map((m) => m.state);
	const inputs = [...document.querySelectorAll("input")].map((i) => i.value);
	for (const [where, text] of Object.entries({
		queries: JSON.stringify(queries),
		mutations: JSON.stringify(mutations),
		localStorage: JSON.stringify({ ...localStorage }),
		sessionStorage: JSON.stringify({ ...sessionStorage }),
		location: `${location.href} ${router.state.location.href}`,
		dom: document.body.innerHTML,
		inputs: JSON.stringify(inputs),
	}))
		expect([
			where,
			text.includes(secret) || text.includes(btoa(secret)),
		]).toEqual([where, false]);
}

/** Add, up to the sign-in step. */
async function toSignIn(name = "web-02") {
	await screen.findByRole("dialog", { name: "Add a server" });
	await type("Name", name);
	await type("Address", "192.168.1.50");
	await type("User", "user");
	await click("Check");
	await click("Trust and continue");
}

async function confirmWithPassword() {
	const dialog = await screen.findByRole("dialog", {
		name: "Confirm it's you",
	});
	await userEvent.type(
		within(dialog).getByLabelText("Password"),
		"panel-password",
	);
	await userEvent.click(
		within(dialog).getByRole("button", { name: "Confirm" }),
	);
}

describe("the list", () => {
	it("says what the page is for while nothing is saved", async () => {
		const router = renderPage();
		expect(
			await screen.findByText(
				"Save the servers you reach over ssh. neod keeps their keys and opens sessions on them for you.",
			),
		).toBeTruthy();
		await click("Add a server");
		expect(
			await screen.findByRole("dialog", { name: "Add a server" }),
		).toBeTruthy();
		expect(router.state.location.search).toMatchObject({ add: true });
	});

	it("shows a row per server with its state, how it signs in and its sessions", async () => {
		const jump = bastion();
		mocks.list.mockResolvedValue([
			server({ jumpId: jump.id, sessions: 2 }),
			jump,
			server({
				id: "srv-00000002",
				name: "nas-01",
				signIn: passwordSignIn(),
				refused: { at: NOW, reason: "password", by: "dest" },
			}),
		]);
		renderPage();
		const rows = await screen.findAllByRole("listitem");
		const row = (name: string) => {
			const found = rows.find((li) =>
				within(li).queryByRole("button", { name }),
			);
			if (!found) throw new Error(name);
			return within(found);
		};
		const web = row("web-02");
		expect(web.getByText("user@192.168.1.50:22")).toBeTruthy();
		expect(web.getByText("via bastion")).toBeTruthy();
		expect(web.getByText("Reached 2 min ago")).toBeTruthy();
		expect(web.getByText("key")).toBeTruthy();
		expect(web.getByText(/2 sessions/)).toBeTruthy();
		const files = web.getByRole("button", { name: "Files" });
		expect(files.getAttribute("aria-disabled")).not.toBe("true");
		const nas = row("nas-01");
		expect(nas.getByText("Saved password refused: not signed in")).toBeTruthy();
		expect(nas.getByText("password")).toBeTruthy();
		expect(
			nas.getByRole("button", { name: "Try the saved password again" }),
		).toBeTruthy();
		expect(nas.queryByRole("button", { name: "Open session" })).toBeNull();
		expect(screen.getByText(/3 saved · 2 reached\./)).toBeTruthy();
	});

	it("opens a session named after the server", async () => {
		mocks.list.mockResolvedValue([server()]);
		mocks.create.mockResolvedValue({ id: "abcde12345" });
		const router = renderPage();
		await click(await screen.findByText("web-02").then(() => "Open session"));
		expect(mocks.create).toHaveBeenCalledWith({
			target: "srv-00000001",
			name: "web-02",
			named: false,
		});
		await waitFor(() =>
			expect(router.state.location.pathname).toBe("/terminal/abcde12345"),
		);
	});

	it("does not remove a jump host that others go through", async () => {
		mocks.list.mockResolvedValue([
			server({ jumpId: "srv-000000b0" }),
			bastion(),
		]);
		renderPage();
		await screen.findByText("bastion");
		await click("More actions for bastion");
		await userEvent.click(
			await screen.findByRole("menuitem", { name: "Remove" }),
		);
		expect(
			screen.getByText(
				"bastion is the jump host of web-02. Change those first.",
			),
		).toBeTruthy();
		expect(screen.queryByRole("button", { name: "Remove server" })).toBeNull();
	});

	it("says what a removal ends and what runs on", async () => {
		mocks.list.mockResolvedValue([server({ sessions: 2 })]);
		renderPage();
		await screen.findByText("web-02");
		await click("More actions for web-02");
		await userEvent.click(
			await screen.findByRole("menuitem", { name: "Remove" }),
		);
		expect(
			screen.getByText(
				"neod forgets the server, its key or saved password and its host key. Sessions neod keeps itself end. Sessions kept in tmux on web-02 keep running there; neod no longer lists them.",
			),
		).toBeTruthy();
	});

	it("removes a server, taking neod's key off it when asked", async () => {
		mocks.list.mockResolvedValue([server()]);
		mocks.remove.mockResolvedValue({ keyRemoved: true, message: null });
		renderPage();
		await screen.findByText("web-02");
		await click("More actions for web-02");
		await userEvent.click(
			await screen.findByRole("menuitem", { name: "Remove" }),
		);
		await userEvent.click(
			screen.getByLabelText("Also remove neod's key from web-02"),
		);
		await click("Remove server");
		expect(mocks.remove).toHaveBeenCalledWith({
			id: "srv-00000001",
			removeKeyFromServer: true,
		});
	});
});

describe("Add a server", () => {
	// what was typed is stored at that moment, although the sheet still holds it
	it("saves a new server without asking about what was typed for it", async () => {
		mocks.add.mockResolvedValue(server());
		let at = () => "";
		queryClient = new QueryClient({
			defaultOptions: { queries: { retry: false } },
		});
		render(
			<QueryClientProvider client={queryClient}>
				<ConfirmProvider>
					<ToastProvider>
						<AskingRouter
							at="/terminal/servers?add=true"
							page={<ServersPage add />}
							onRouter={(href) => {
								at = href;
							}}
						/>
					</ToastProvider>
				</ConfirmProvider>
			</QueryClientProvider>,
		);
		await toSignIn();
		await click("Save");
		await waitFor(() => expect(at()).toBe("/terminal/servers"));
		expect(screen.queryByText("Discard unsaved changes?")).toBeNull();
	});

	it("holds its screen for what is typed for a new server", async () => {
		const { Kept, held } = keptApp();
		renderPage("/terminal/servers?add=true", Kept);
		await screen.findByRole("dialog", { name: "Add a server" });
		expect(held()).toBe(false);
		await type("Name", "web-02");
		expect(held()).toBe(true);
		await userEvent.clear(screen.getByLabelText("Name"));
		expect(held()).toBe(false);
	});

	it("removes a server with a changed form without asking about the form", async () => {
		const saved = server();
		mocks.list.mockResolvedValue([saved]);
		mocks.remove.mockResolvedValue({ message: null });
		let at = () => "";
		queryClient = new QueryClient({
			defaultOptions: { queries: { retry: false } },
		});
		render(
			<QueryClientProvider client={queryClient}>
				<ConfirmProvider>
					<ToastProvider>
						<AskingRouter
							at={`/terminal/servers?server=${saved.id}`}
							page={<ServersPage selected={saved.id} />}
							onRouter={(href) => {
								at = href;
							}}
						/>
					</ToastProvider>
				</ConfirmProvider>
			</QueryClientProvider>,
		);
		await screen.findByRole("dialog", { name: saved.name });
		await type("Name", "-changed");
		await click("Remove…");
		await click("Remove server");
		await waitFor(() => expect(at()).toBe("/terminal/servers"));
		expect(screen.queryByText("Discard unsaved changes?")).toBeNull();
	});

	it("checks, shows the host key, sets up neod's key and offers a session", async () => {
		const saved = server();
		mocks.add.mockRejectedValueOnce(confirmRequiredError());
		mocks.add.mockResolvedValue(saved);
		mocks.installKey.mockResolvedValue(saved);
		mocks.create.mockResolvedValue({ id: "abcde12345" });
		const router = renderPage("/terminal/servers?add=true");
		await screen.findByRole("dialog", { name: "Add a server" });
		// nothing can be trusted before a key was shown
		expect(
			screen.queryByRole("button", { name: "Trust and continue" }),
		).toBeNull();
		await toSignIn();
		expect(mocks.probe).toHaveBeenCalledWith({
			address: "192.168.1.50",
			port: 22,
			user: "user",
		});
		expect(mocks.add).not.toHaveBeenCalled();
		await type("Password of user", PLANTED);
		await click("Set it up");
		await confirmWithPassword();
		expect(await screen.findByText("Linux 6.12.0")).toBeTruthy();
		expect(mocks.add).toHaveBeenLastCalledWith({
			name: "web-02",
			address: "192.168.1.50",
			port: 22,
			user: "user",
			colour: "blue",
			trustedFingerprint: FINGERPRINT,
			signIn: { kind: "key", key: { source: "own" } },
		});
		expect(mocks.installKey).toHaveBeenCalledWith({
			id: saved.id,
			password: PLANTED,
		});
		expect(carriers(PLANTED)).toEqual(["installKey"]);
		expectNowhere(PLANTED, router);
		await click("Open a session");
		expect(mocks.create).toHaveBeenCalledWith({
			target: saved.id,
			name: "web-02",
			named: false,
		});
	});

	it("shows the compare hint, and why a check failed with nothing to trust", async () => {
		mocks.probe.mockResolvedValueOnce({
			reachable: false,
			hostKey: null,
			authMethods: [],
			error:
				"192.168.1.50 (192.168.1.50:22) cannot be reached: connection refused.",
		});
		renderPage("/terminal/servers?add=true");
		await screen.findByRole("dialog", { name: "Add a server" });
		await type("Name", "web-02");
		await type("Address", "192.168.1.50");
		await type("User", "user");
		await click("Check");
		expect(
			screen.getByText(/cannot be reached: connection refused\./),
		).toBeTruthy();
		expect(
			screen.queryByRole("button", { name: "Trust and continue" }),
		).toBeNull();
		await click("Try again");
		expect(
			await screen.findByText("web-02 answered with this host key"),
		).toBeTruthy();
		expect(screen.getByText(FINGERPRINT)).toBeTruthy();
		expect(
			screen.getByText("ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub"),
		).toBeTruthy();
	});

	it("scrolls a failure into view: the button that caused it is below the fold", async () => {
		const scrolled = vi.fn();
		Element.prototype.scrollIntoView = scrolled;
		mocks.probe.mockRejectedValue(trpcError("Not now.", "UNAVAILABLE"));
		renderPage("/terminal/servers?add=true");
		await screen.findByRole("dialog", { name: "Add a server" });
		await type("Name", "web-02");
		await type("Address", "192.168.1.50");
		await type("User", "user");
		await click("Check");
		const failure = await screen.findByText("Not now.");
		const at = scrolled.mock.contexts as Element[];
		expect(at.some((node) => node.contains(failure))).toBe(true);
	});

	it("keeps a mistake at its field and asks nothing", async () => {
		mocks.list.mockResolvedValue([server()]);
		renderPage("/terminal/servers?add=true");
		await screen.findByRole("dialog", { name: "Add a server" });
		await type("Name", "web-02");
		await type("Address", "not an address");
		await type("User", "-x");
		await click("Check");
		expect(
			screen.getByText("A server named web-02 is already saved."),
		).toBeTruthy();
		expect(
			screen.getByText(
				"Enter a host name or an IP address (no spaces, no % and not starting with -).",
			),
		).toBeTruthy();
		expect(mocks.probe).not.toHaveBeenCalled();
	});

	// files on servers are a later milestone: nothing promises them yet
	it("does not promise files", async () => {
		renderPage("/terminal/servers?add=true");
		await screen.findByRole("dialog", { name: "Add a server" });
		expect(
			screen.getByText(
				"Saved servers get sessions and tabs. neod does not manage them.",
			),
		).toBeTruthy();
	});

	it("fills in the address of a backed-up server when asked", async () => {
		renderPage("/terminal/servers?add=true");
		await screen.findByRole("dialog", { name: "Add a server" });
		expect(mocks.backups).not.toHaveBeenCalled();
		await click("Use the address of a backed-up server");
		await userEvent.selectOptions(
			await screen.findByLabelText("Backed-up server"),
			"nas-01",
		);
		expect(field("Address").value).toBe("192.168.1.53");
		expect(field("Port").value).toBe("2022");
		expect(field("User").value).toBe("backup");
		expect(field("Name").value).toBe("nas-01");
	});

	it("preselects the saved password for a server that takes no keys", async () => {
		mocks.probe.mockResolvedValue({
			...PROBE,
			authMethods: ["keyboard-interactive"],
		});
		renderPage("/terminal/servers?add=true");
		await toSignIn();
		const radio = (name: RegExp) =>
			screen.getByRole("radio", { name }) as HTMLInputElement;
		expect(radio(/A saved password/).checked).toBe(true);
		expect(radio(/A key neod makes/).disabled).toBe(true);
		expect(radio(/One of your keys/).disabled).toBe(true);
		expect(
			screen.getAllByText("web-02 does not accept keys for user"),
		).toHaveLength(2);
		expect(
			screen.getByText(
				"neod keeps it sealed and gives it only to this server, after its host key matched. One wrong try stops neod from using it until you enter it again.",
			),
		).toBeTruthy();
		// a password is saved by its test only
		expect(screen.queryByRole("button", { name: "Save" })).toBeNull();
	});

	it("does not offer a saved password to a server that takes none", async () => {
		mocks.probe.mockResolvedValue({ ...PROBE, authMethods: ["publickey"] });
		renderPage("/terminal/servers?add=true");
		await toSignIn();
		expect(
			screen.queryByRole("radio", { name: /A saved password/ }),
		).toBeNull();
		expect(screen.getByRole("button", { name: "Save" })).toBeTruthy();
	});

	it("saves a password only when its test passed, and empties the field", async () => {
		const saved = server({ signIn: passwordSignIn() });
		mocks.probe.mockResolvedValue({ ...PROBE, authMethods: ["password"] });
		mocks.add.mockResolvedValue(saved);
		const router = renderPage("/terminal/servers?add=true");
		await toSignIn();
		await type("Password of user", PLANTED);
		await click("Test");
		expect(await screen.findByText("Linux 6.12.0")).toBeTruthy();
		expect(mocks.add).toHaveBeenCalledWith(
			expect.objectContaining({
				signIn: { kind: "password", password: PLANTED },
			}),
		);
		expect(carriers(PLANTED)).toEqual(["add"]);
		expectNowhere(PLANTED, router);
	});

	it.each([
		"Wrong user or password.",
		"web-02 does not accept passwords for user. Sign in with a key.",
		...PasswordRefusal.options.map((reason) =>
			passwordRefusalText(reason, "web-02", "user"),
		),
	])("stays at the sign-in with its text: %s", async (text) => {
		mocks.probe.mockResolvedValue({ ...PROBE, authMethods: ["password"] });
		mocks.add.mockRejectedValue(trpcError(text, "UNAVAILABLE"));
		const router = renderPage("/terminal/servers?add=true");
		await toSignIn();
		await type("Password of user", PLANTED);
		await click("Test");
		expect(await screen.findByText(text)).toBeTruthy();
		expect(field("Password of user").value).toBe("");
		expectNowhere(PLANTED, router);
	});

	it("forgets a typed password when the sheet is closed", async () => {
		const router = renderPage("/terminal/servers?add=true");
		await toSignIn();
		await type("Password of user", PLANTED);
		await click("Cancel");
		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
		expectNowhere(PLANTED, router);
		expect(carriers(PLANTED)).toEqual([]);
	});

	// design D9: what neod leaves on somebody else's computer is said before anything is put there
	it("says what neod leaves on the server, for a key and for a saved password", async () => {
		renderPage("/terminal/servers?add=true");
		await toSignIn();
		const box = () =>
			screen.getByRole("note", { name: "What neod leaves on web-02" })
				.textContent;
		expect(box()).toBe(
			"What neod leaves on web-02the key line in ~/.ssh/authorized_keys · ~/.config/neo/tmux.conf and its own tmux socket · pasted files in ~/.neo/uploads; those older than a day go at the next paste. Remove can take the key line out again.",
		);
		await userEvent.click(
			screen.getByRole("radio", { name: /A saved password/ }),
		);
		expect(box()).toBe(
			"What neod leaves on web-02nothing about the login: the password stays in neod · ~/.config/neo/tmux.conf and its own tmux socket (when tmux is installed) · pasted files in ~/.neo/uploads; those older than a day go at the next paste.",
		);
	});

	it("says what a key of the owner's can do once neod holds it", async () => {
		renderPage("/terminal/servers?add=true");
		await toSignIn();
		await userEvent.click(
			screen.getByRole("radio", { name: /One of your keys/ }),
		);
		expect(
			screen.getByText(
				"neod keeps this key sealed. It can log in wherever this key can.",
			),
		).toBeTruthy();
	});

	// the server's own refusal of the input would come as raw text, after the confirmation was used up
	it.each([
		["Test", /A saved password/],
		["Set it up", /A key neod makes/],
	])(
		"keeps a password that is too long at its field and asks nothing: %s",
		async (button, kind) => {
			renderPage("/terminal/servers?add=true");
			await toSignIn();
			await userEvent.click(screen.getByRole("radio", { name: kind }));
			fireEvent.change(field("Password of user"), {
				target: { value: "ü".repeat(512) },
			});
			await click(button);
			expect(screen.getByText(PASSWORD_MESSAGE)).toBeTruthy();
			expect(mocks.add).not.toHaveBeenCalled();
			expect(mocks.installKey).not.toHaveBeenCalled();
		},
	);

	it("does not let the address be edited while it is checked", async () => {
		mocks.probe.mockReturnValue(new Promise(() => {}));
		renderPage("/terminal/servers?add=true");
		await screen.findByRole("dialog", { name: "Add a server" });
		await type("Name", "web-02");
		await type("Address", "192.168.1.50");
		await type("User", "user");
		await click("Check");
		for (const label of ["Name", "Address", "Port", "User", "Jump host"])
			expect([label, field(label).matches(":disabled")]).toEqual([label, true]);
	});

	it("shows the line to add by hand once the server is saved", async () => {
		const saved = server({ signIn: keySignIn({ installedAt: null }) });
		mocks.add.mockResolvedValue(saved);
		renderPage("/terminal/servers?add=true");
		await toSignIn();
		await userEvent.click(screen.getByLabelText("I'll add it myself"));
		await click("Show the line");
		const command = (await screen.findByLabelText(
			"command",
		)) as HTMLInputElement;
		expect(command.value).toBe(
			"mkdir -p ~/.ssh && chmod 700 ~/.ssh && echo 'restrict,pty ssh-ed25519 AAAAC3NzaC1 neod-srv-00000001' >> ~/.ssh/authorized_keys",
		);
		await click("Test");
		expect(mocks.test).toHaveBeenCalledWith({ id: saved.id });
	});
});

/** A saved server whose last try met another host key than the trusted one. */
const changedKey = () =>
	server({
		last: { at: NOW - 60_000, ok: false, text: hostKeyChangedText("web-02") },
	});

describe("a server's details", () => {
	const open = async (...servers: SshServerView[]) => {
		mocks.list.mockResolvedValue(servers);
		const router = renderPage(
			`/terminal/servers?server=${servers[0]?.id ?? ""}`,
		);
		await screen.findByRole("dialog", { name: servers[0]?.name });
		return router;
	};

	it("holds its screen while a change is not saved", async () => {
		const { Kept, held } = keptApp();
		mocks.list.mockResolvedValue([server()]);
		renderPage(`/terminal/servers?server=${server().id}`, Kept);
		await screen.findByRole("dialog", { name: server().name });
		expect(held()).toBe(false);
		await type(/^Group/, "home");
		expect(held()).toBe(true);
	});

	it("changes the saved password, and keeps it nowhere", async () => {
		const view = server({ signIn: passwordSignIn() });
		mocks.setPassword.mockResolvedValue(view);
		const router = await open(view);
		expect(screen.getByText(/^Saved since /)).toBeTruthy();
		await type("Password of user", PLANTED);
		await click("Change password");
		await waitFor(() =>
			expect(mocks.setPassword).toHaveBeenCalledWith({
				id: view.id,
				password: PLANTED,
			}),
		);
		expect(carriers(PLANTED)).toEqual(["setPassword"]);
		expectNowhere(PLANTED, router);
	});

	it("empties the field when the password was wrong", async () => {
		mocks.setPassword.mockRejectedValue(
			trpcError("Wrong user or password.", "INVALID"),
		);
		const router = await open(server({ signIn: passwordSignIn() }));
		await type("Password of user", PLANTED);
		await click("Change password");
		expect(await screen.findByText("Wrong user or password.")).toBeTruthy();
		expectNowhere(PLANTED, router);
	});

	it("asks once before the saved password is removed", async () => {
		const view = server({ signIn: passwordSignIn() });
		mocks.removePassword.mockResolvedValue(view);
		await open(view);
		await click("Remove saved password");
		expect(screen.getByText(/Sessions in tmux keep running/)).toBeTruthy();
		expect(mocks.removePassword).not.toHaveBeenCalled();
		await click("Remove password");
		expect(mocks.removePassword).toHaveBeenCalledWith({ id: view.id });
	});

	it("says that the password stays when the key could not be set up", async () => {
		mocks.useKeyInstead.mockRejectedValue(
			trpcError("web-02 refused neod's key for user.", "UNAVAILABLE"),
		);
		await open(server({ signIn: passwordSignIn() }));
		await click("Use a key instead");
		expect(
			await screen.findByText(
				"web-02 refused neod's key for user. The password stays saved.",
			),
		).toBeTruthy();
	});

	it("offers to enter or retry a refused password, not to use a key instead", async () => {
		const view = server({
			signIn: passwordSignIn(),
			refused: { at: NOW, reason: "password", by: "dest" },
		});
		mocks.retryPassword.mockResolvedValue(view);
		await open(view);
		const dialog = screen.getByRole("dialog", { name: "web-02" });
		expect(
			within(dialog).getByText(
				passwordRefusalText("password", "web-02", "user"),
			),
		).toBeTruthy();
		expect(
			within(dialog).getByRole("button", { name: "Enter the password" }),
		).toBeTruthy();
		expect(
			within(dialog).queryByRole("button", { name: "Use a key instead" }),
		).toBeNull();
		await userEvent.click(
			within(dialog).getByRole("button", {
				name: "Try the saved password again",
			}),
		);
		expect(mocks.retryPassword).toHaveBeenCalledWith({ id: view.id });
	});

	// behind a marked jump host it is the jump host's password that will be sent: the question names that server
	it.each(["list", "details"])(
		"names the jump host in the question before its password is tried again, from the %s",
		async (from) => {
			const jump = bastion({
				signIn: passwordSignIn(),
				refused: { at: NOW, reason: "password", by: "dest" },
			});
			const web = server({
				jumpId: jump.id,
				refused: { at: NOW, reason: "password", by: "jump" },
			});
			mocks.list.mockResolvedValue([web, jump]);
			mocks.retryPassword.mockRejectedValue(confirmRequiredError());
			renderPage(
				from === "list"
					? "/terminal/servers"
					: `/terminal/servers?server=${web.id}`,
			);
			const scope =
				from === "list"
					? within(
							(await screen.findByRole("button", { name: "web-02" })).closest(
								"li",
							) as HTMLElement,
						)
					: within(await screen.findByRole("dialog", { name: "web-02" }));
			await userEvent.click(
				scope.getByRole("button", { name: "Try the saved password again" }),
			);
			const question = await screen.findByRole("dialog", {
				name: "Confirm it's you",
			});
			expect(
				within(question).getByText("Try the saved password of bastion again"),
			).toBeTruthy();
			expect(mocks.retryPassword).toHaveBeenCalledWith({ id: web.id });
		},
	);

	it("leads to the jump host when the refused password is its own", async () => {
		const jump = bastion({
			signIn: passwordSignIn(),
			refused: { at: NOW, reason: "password", by: "dest" },
		});
		mocks.setPassword.mockResolvedValue(jump);
		const router = await open(
			server({
				jumpId: jump.id,
				refused: { at: NOW, reason: "password", by: "jump" },
			}),
			jump,
		);
		await userEvent.click(
			within(screen.getByRole("dialog", { name: "web-02" })).getByRole(
				"button",
				{ name: "Enter the password" },
			),
		);
		await waitFor(() =>
			expect(router.state.location.search).toMatchObject({ server: jump.id }),
		);
		const secret = "pw-JUMP-PLANTED-41b2";
		await screen.findByRole("dialog", { name: "bastion" });
		await type("Password of jumper", secret);
		await click("Enter the password");
		await waitFor(() =>
			expect(mocks.setPassword).toHaveBeenCalledWith({
				id: jump.id,
				password: secret,
			}),
		);
		expect(carriers(secret)).toEqual(["setPassword"]);
		expectNowhere(secret, router);
	});

	it("shows both fingerprints of a changed host key before the new one can be trusted", async () => {
		const view = server({
			signIn: passwordSignIn(),
			last: {
				at: NOW - 60_000,
				ok: false,
				text: "web-02 answered with a different host key than the one you trusted. neod did not connect.",
			},
		});
		let answer: (value: unknown) => void = () => {};
		mocks.probe.mockReturnValue(
			new Promise((resolve) => {
				answer = resolve;
			}),
		);
		mocks.trustHostKey.mockResolvedValue(view);
		await open(view);
		const trust = screen.getByRole("button", {
			name: "Trust the new key",
		}) as HTMLButtonElement;
		expect(trust.disabled).toBe(true);
		expect(screen.getByText(view.hostKey?.fingerprint ?? "")).toBeTruthy();
		answer({
			...PROBE,
			hostKey: { type: "ED25519", fingerprint: "SHA256:newnewnew" },
		});
		expect(await screen.findByText("SHA256:newnewnew")).toBeTruthy();
		expect(
			screen.getByText(
				"The saved password is sent to this server at the next login.",
			),
		).toBeTruthy();
		await click("Trust the new key");
		expect(mocks.trustHostKey).toHaveBeenCalledWith({
			id: view.id,
			fingerprint: "SHA256:newnewnew",
		});
	});

	it("takes the answer of the latest question about the host key, not the last one to arrive", async () => {
		const answers: ((value: unknown) => void)[] = [];
		mocks.probe.mockImplementation(
			() => new Promise((resolve) => answers.push(resolve)),
		);
		await open(changedKey());
		await click("Check again");
		const said = (fingerprint: string) => ({
			...PROBE,
			hostKey: { type: "ED25519", fingerprint },
		});
		answers[1]?.(said("SHA256:latest"));
		expect(await screen.findByText("SHA256:latest")).toBeTruthy();
		await act(async () => answers[0]?.(said("SHA256:outdated")));
		expect(screen.queryByText("SHA256:outdated")).toBeNull();
		expect(screen.getByText("SHA256:latest")).toBeTruthy();
	});

	it("offers a test when the server answers with the trusted key again", async () => {
		const view = changedKey();
		await open(view);
		expect(
			await screen.findByText(
				"The server answers with the trusted key again. A test clears the warning.",
			),
		).toBeTruthy();
		await click("Test web-02");
		expect(mocks.test).toHaveBeenCalledWith({ id: view.id });
	});

	// a test of the jump host does not clear what the server behind it saw
	it("tests the server behind a jump host whose key changed back", async () => {
		const jump = bastion();
		const web = server({
			jumpId: jump.id,
			last: {
				at: NOW - 60_000,
				ok: false,
				text: hostKeyChangedText("bastion"),
			},
		});
		await open(jump, web);
		await screen.findByText(/answers with the trusted key again/);
		await click("Test web-02");
		expect(mocks.test).toHaveBeenCalledWith({ id: web.id });
		expect(mocks.test).not.toHaveBeenCalledWith({ id: jump.id });
	});

	it("says what a new address clears before it is saved", async () => {
		const view = server({ signIn: passwordSignIn() });
		mocks.update.mockResolvedValue({
			server: view,
			cleared: { hostKey: true, password: true },
			message: null,
		});
		await open(view);
		await userEvent.clear(field("Address"));
		await type("Address", "192.168.1.60");
		expect(
			screen.getByText(
				"The saved password and the trusted host key of web-02 are cleared; check the server again.",
			),
		).toBeTruthy();
		await click("Save");
		expect(mocks.update).toHaveBeenCalledWith({
			id: view.id,
			address: "192.168.1.60",
		});
	});

	const ENDS =
		"Saving ends the sessions neod keeps itself on web-02. Sessions in tmux keep running on the server; neod stops listing any it does not find with the new settings.";

	it.each([
		["Address", "192.168.1.60"],
		["Port", "2200"],
		["User", "admin"],
		["Jump host", "bastion"],
	])(
		"says what saving another %s does to the running sessions",
		async (label, value) => {
			await open(server({ sessions: 2 }), bastion({ usedAsJumpBy: [] }));
			expect(screen.queryByText(/Saving ends/)).toBeNull();
			if (label === "Jump host")
				await userEvent.selectOptions(screen.getByLabelText(label), value);
			else {
				await userEvent.clear(field(label));
				await type(label, value);
			}
			expect(screen.getByText(new RegExp(ENDS))).toBeTruthy();
		},
	);

	it("says that tmux sessions drop out of the list when neod is to keep sessions itself", async () => {
		await open(server({ sessions: 2 }));
		await userEvent.selectOptions(screen.getByLabelText("Sessions"), "neod");
		expect(
			screen.getByText(
				"Sessions in tmux on web-02 keep running there, but neod no longer lists them. Sessions neod keeps itself go on.",
			),
		).toBeTruthy();
		await userEvent.clear(field("Address"));
		await type("Address", "192.168.1.60");
		expect(
			screen.getByText(
				/Saving ends the sessions neod keeps itself on web-02\. Sessions in tmux keep running on the server, but neod no longer lists them\./,
			),
		).toBeTruthy();
	});

	it("says nothing of sessions while the server has none", async () => {
		await open(server({ sessions: 0 }));
		await userEvent.clear(field("Address"));
		await type("Address", "192.168.1.60");
		await userEvent.selectOptions(screen.getByLabelText("Sessions"), "neod");
		expect(screen.queryByText(/keep running/)).toBeNull();
	});
});
