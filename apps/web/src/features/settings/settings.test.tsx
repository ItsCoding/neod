import type { KnownHost, SshKeyInfo } from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	createMemoryHistory,
	createRootRoute,
	createRoute,
	createRouter,
	RouterProvider,
} from "@tanstack/react-router";
import {
	fireEvent,
	render,
	screen,
	waitFor,
	within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "@/components/ui/toast";
import { ConfirmProvider } from "@/features/auth/ConfirmDialog";
import { confirmRequiredError } from "@/test/errors";
import { mockViewport } from "@/test/media";
import { KeysPage } from "./KeysPage";
import { SettingsPage } from "./SettingsPage";

const api = vi.hoisted(() => ({
	auth: { confirm: { mutate: vi.fn() } },
	totp: { status: { query: vi.fn() } },
	sshKeys: {
		list: { query: vi.fn() },
		generate: { mutate: vi.fn() },
		import: { mutate: vi.fn() },
		delete: { mutate: vi.fn() },
		setDefault: { mutate: vi.fn() },
	},
	knownHosts: { list: { query: vi.fn() }, remove: { mutate: vi.fn() } },
	apiTokens: { list: { query: vi.fn() } },
}));

vi.mock("@/lib/trpc", () => ({ trpcClient: api }));

const T0 = Date.UTC(2026, 9, 28, 12);
const PEM =
	"-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQ==\n-----END OPENSSH PRIVATE KEY-----";

const ed: SshKeyInfo = {
	name: "id_neo_1",
	type: "ed25519",
	fingerprint: `SHA256:${"A".repeat(43)}`,
	publicKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIEXAMPLE neo@neo-host",
	comment: "neo@neo-host",
	isDefault: true,
	createdAt: T0,
	lastUsedAt: null,
};
const rsa: SshKeyInfo = {
	...ed,
	name: "laptop",
	type: "rsa",
	fingerprint: `SHA256:${"B".repeat(43)}`,
	publicKey: "ssh-rsa AAAAB3NzaC1yc2EAAAA laptop",
	comment: "laptop",
	isDefault: false,
	lastUsedAt: T0 - 3_600_000,
};
const host: KnownHost = {
	host: "neo-host.lan",
	port: 22,
	keyType: "ed25519",
	fingerprint: `SHA256:${"C".repeat(43)}`,
	firstSeenAt: T0,
};

/** Renders the settings pages in a memory router at `path` (only these routes exist); `frame`: the classes of a box around. */
function renderAt(path: string, frame?: string) {
	const box = document.body.appendChild(document.createElement("div"));
	if (frame) box.className = frame;
	const root = createRootRoute();
	const routeTree = root.addChildren([
		createRoute({
			getParentRoute: () => root,
			path: "/settings",
			component: SettingsPage,
		}),
		createRoute({
			getParentRoute: () => root,
			path: "/settings/keys",
			component: KeysPage,
		}),
		createRoute({
			getParentRoute: () => root,
			path: "/settings/appearance",
			component: () => <p>appearance page</p>,
		}),
	]);
	const router = createRouter({
		routeTree,
		history: createMemoryHistory({ initialEntries: [path] }),
	});
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
	});
	render(
		<QueryClientProvider client={client}>
			<ToastProvider>
				<ConfirmProvider>
					<RouterProvider router={router} />
				</ConfirmProvider>
			</ToastProvider>
		</QueryClientProvider>,
		{ container: box },
	);
	return router;
}

const dialog = () => within(screen.getByRole("dialog"));

async function openImport(user: ReturnType<typeof userEvent.setup>) {
	await user.click(await screen.findByRole("button", { name: "Import key" }));
	return dialog();
}

beforeEach(() => {
	mockViewport(true);
	api.sshKeys.list.query.mockResolvedValue([ed, rsa]);
	api.knownHosts.list.query.mockResolvedValue([host]);
	api.apiTokens.list.query.mockResolvedValue([]);
	api.sshKeys.generate.mutate.mockReset();
	api.sshKeys.import.mutate.mockReset();
	api.sshKeys.delete.mutate.mockReset();
	api.sshKeys.setDefault.mutate.mockReset();
	api.knownHosts.remove.mutate.mockReset();
	api.auth.confirm.mutate.mockReset();
	api.auth.confirm.mutate.mockResolvedValue({ csrfToken: "fresh" });
	api.totp.status.query.mockResolvedValue({
		enabled: false,
		recoveryCodesRemaining: 0,
	});
});

describe("Keys & tokens: list", () => {
	it.each(["light", "dark"])(
		"lists the keys and the known host with the default marker in the %s theme",
		async (theme) => {
			document.documentElement.setAttribute("data-theme", theme);
			renderAt("/settings/keys");
			expect(await screen.findByText("neo-host.lan:22")).toBeTruthy();
			expect(screen.getAllByText("id_neo_1").length).toBeGreaterThan(0);
			expect(screen.getAllByText("laptop").length).toBeGreaterThan(0);
			expect(screen.getAllByText("Default").length).toBeGreaterThan(0);
			expect(screen.getAllByText("Never").length).toBeGreaterThan(0);
			document.documentElement.removeAttribute("data-theme");
		},
	);
});

describe("Keys & tokens: the vault is not available", () => {
	it("blocks Import and Generate with a reachable reason, names the way out and offers Try again", async () => {
		const user = userEvent.setup();
		api.sshKeys.list.query
			.mockRejectedValueOnce(new Error("The key vault is not available"))
			.mockResolvedValue([ed, rsa]);
		renderAt("/settings/keys");
		expect(await screen.findByText("Could not load the keys")).toBeTruthy();
		expect(screen.getAllByText(/sudo neo secrets init/).length).toBeGreaterThan(
			0,
		);
		for (const name of ["Import key", "Generate key"]) {
			const button = screen.getByRole("button", { name }) as HTMLButtonElement;
			// Not natively disabled: focusable, and the reason is its description.
			expect(button.disabled, name).toBe(false);
			expect(button.getAttribute("aria-disabled"), name).toBe("true");
			const reason = document.getElementById(
				button.getAttribute("aria-describedby") ?? "",
			);
			expect(reason?.textContent, name).toMatch(/sudo neo secrets init/);
			await user.click(button);
		}
		expect(screen.queryByRole("dialog")).toBeNull();
		await user.click(screen.getByRole("button", { name: "Try again" }));
		expect(await screen.findAllByText("id_neo_1")).not.toHaveLength(0);
		expect(screen.queryByText("Could not load the keys")).toBeNull();
		expect(
			screen
				.getByRole("button", { name: "Generate key" })
				.getAttribute("aria-disabled"),
		).toBeNull();
	});
});

describe("Keys & tokens: generate", () => {
	it("generates one key with the typed name and comment", async () => {
		const user = userEvent.setup();
		api.sshKeys.generate.mutate.mockResolvedValue({
			...rsa,
			name: "deploy",
			comment: "ci",
		});
		renderAt("/settings/keys");
		await user.click(
			await screen.findByRole("button", { name: "Generate key" }),
		);
		const form = dialog();
		const name = form.getByLabelText("Name");
		await user.clear(name);
		await user.type(name, "deploy");
		await user.type(form.getByLabelText(/Comment/), "ci");
		await user.click(form.getByRole("button", { name: "Generate key" }));
		await waitFor(() =>
			expect(api.sshKeys.generate.mutate).toHaveBeenCalledTimes(1),
		);
		expect(api.sshKeys.generate.mutate).toHaveBeenCalledWith({
			name: "deploy",
			comment: "ci",
		});
	});

	it.each([
		"../etc",
		"Deploy Key",
		"a/b",
		"$(id)",
		"名前",
		"-lead",
		"x".repeat(64),
	])("rejects the name %s on the client", async (name) => {
		const user = userEvent.setup();
		renderAt("/settings/keys");
		await user.click(
			await screen.findByRole("button", { name: "Generate key" }),
		);
		const field = dialog().getByLabelText("Name");
		await user.clear(field);
		await user.type(field, name);
		await user.click(dialog().getByRole("button", { name: "Generate key" }));
		expect(
			await dialog().findByText(/Use lowercase letters, digits/),
		).toBeTruthy();
		expect(api.sshKeys.generate.mutate).not.toHaveBeenCalled();
	});
});

describe("Keys & tokens: import", () => {
	it("asks to sign in again when the server asks for a confirmation, then imports the key once confirmed", async () => {
		const user = userEvent.setup();
		api.sshKeys.import.mutate
			.mockRejectedValueOnce(confirmRequiredError())
			.mockResolvedValueOnce({ ...rsa, name: "tablet" });
		renderAt("/settings/keys");
		const form = await openImport(user);
		await user.type(form.getByLabelText("Name"), "tablet");
		fireEvent.change(form.getByLabelText("Private key"), {
			target: { value: PEM },
		});
		await user.click(form.getByRole("button", { name: "Import key" }));

		await user.type(await screen.findByLabelText("Password"), "pw");
		await user.click(screen.getByRole("button", { name: "Confirm" }));

		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
		expect(api.auth.confirm.mutate).toHaveBeenCalledWith({ password: "pw" });
		expect(api.sshKeys.import.mutate).toHaveBeenCalledTimes(2);
		expect(api.sshKeys.import.mutate).toHaveBeenLastCalledWith({
			name: "tablet",
			privateKey: PEM,
		});
	});

	it("sends the key once and clears the secret from the form while the request is pending", async () => {
		const user = userEvent.setup();
		api.sshKeys.import.mutate.mockReturnValue(new Promise(() => {}));
		renderAt("/settings/keys");
		const form = await openImport(user);
		await user.type(form.getByLabelText("Name"), "tablet");
		fireEvent.change(form.getByLabelText("Private key"), {
			target: { value: PEM },
		});
		await user.type(form.getByLabelText("Passphrase"), "pw");
		await user.click(form.getByRole("button", { name: "Import key" }));

		await waitFor(() =>
			expect(api.sshKeys.import.mutate).toHaveBeenCalledTimes(1),
		);
		expect(api.sshKeys.import.mutate).toHaveBeenCalledWith({
			name: "tablet",
			privateKey: PEM,
			passphrase: "pw",
		});
		expect(
			(form.getByLabelText("Private key") as HTMLTextAreaElement).value,
		).toBe("");
		expect((form.getByLabelText("Passphrase") as HTMLInputElement).value).toBe(
			"",
		);
		expect(document.body.textContent).not.toContain("b3BlbnNzaC1r");
	});

	it("drops the typed key when the dialog is cancelled", async () => {
		const user = userEvent.setup();
		renderAt("/settings/keys");
		const form = await openImport(user);
		fireEvent.change(form.getByLabelText("Private key"), {
			target: { value: PEM },
		});
		await user.click(form.getByRole("button", { name: "Cancel" }));
		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
		expect(document.body.textContent).not.toContain("b3BlbnNzaC1r");

		const again = await openImport(user);
		expect(
			(again.getByLabelText("Private key") as HTMLTextAreaElement).value,
		).toBe("");
	});

	it("reads a chosen key file into the form", async () => {
		const user = userEvent.setup();
		renderAt("/settings/keys");
		const form = await openImport(user);
		await user.upload(
			form.getByLabelText("Key file"),
			new File([PEM], "id_ed25519"),
		);
		await waitFor(() =>
			expect(
				(form.getByLabelText("Private key") as HTMLTextAreaElement).value,
			).toBe(PEM),
		);
	});
});

describe("Keys & tokens: key actions", () => {
	it("asks before deleting and shows the server's refusal", async () => {
		const user = userEvent.setup();
		api.sshKeys.delete.mutate.mockRejectedValue(
			new Error(
				"The default key cannot be deleted. Make another key the default first.",
			),
		);
		renderAt("/settings/keys");
		const [firstRow] = await screen.findAllByRole("button", {
			name: "More actions",
		});
		await user.click(firstRow as HTMLElement);
		await user.click(await screen.findByRole("menuitem", { name: /Delete/ }));

		expect(
			await screen.findByText(
				/The default key and the only key cannot be deleted/,
			),
		).toBeTruthy();
		expect(api.sshKeys.delete.mutate).not.toHaveBeenCalled();

		await user.click(dialog().getByRole("button", { name: "Delete key" }));
		expect(
			await dialog().findByText(
				"The default key cannot be deleted. Make another key the default first.",
			),
		).toBeTruthy();
		expect(api.sshKeys.delete.mutate).toHaveBeenCalledWith({
			name: "id_neo_1",
		});
	});

	it("keeps the delete dialog open without an error when the sign-in is cancelled", async () => {
		const user = userEvent.setup();
		api.sshKeys.delete.mutate.mockRejectedValue(confirmRequiredError());
		renderAt("/settings/keys");
		const [firstRow] = await screen.findAllByRole("button", {
			name: "More actions",
		});
		await user.click(firstRow as HTMLElement);
		await user.click(await screen.findByRole("menuitem", { name: /Delete/ }));
		await user.click(dialog().getByRole("button", { name: "Delete key" }));

		await user.click(await screen.findByRole("button", { name: "Cancel" }));
		await waitFor(() => expect(screen.queryByLabelText("Password")).toBeNull());
		expect(api.sshKeys.delete.mutate).toHaveBeenCalledOnce();
		expect(screen.queryByText("Not done")).toBeNull();
		expect(screen.getByRole("dialog")).toBeTruthy();
	});

	it("warns about authorized_keys, then makes another key the default from its menu", async () => {
		const user = userEvent.setup();
		api.sshKeys.setDefault.mutate.mockResolvedValue({ ok: true });
		renderAt("/settings/keys");
		const rows = await screen.findAllByRole("button", { name: "More actions" });
		await user.click(rows[1] as HTMLElement);
		await user.click(
			await screen.findByRole("menuitem", { name: "Set as default" }),
		);
		expect(await screen.findByText(/authorized_keys/)).toBeTruthy();
		expect(api.sshKeys.setDefault.mutate).not.toHaveBeenCalled();
		await user.click(
			dialog().getByRole("button", { name: "Make default key" }),
		);
		await waitFor(() =>
			expect(api.sshKeys.setDefault.mutate).toHaveBeenCalledWith({
				name: "laptop",
			}),
		);
	});
});

describe("Keys & tokens: known hosts", () => {
	it("asks to sign in again when the server asks for a confirmation, then forgets the host once confirmed", async () => {
		const user = userEvent.setup();
		api.knownHosts.remove.mutate
			.mockRejectedValueOnce(confirmRequiredError())
			.mockResolvedValueOnce({ ok: true });
		renderAt("/settings/keys");
		await screen.findByText("neo-host.lan:22");
		const rows = await screen.findAllByRole("button", { name: "More actions" });
		await user.click(rows.at(-1) as HTMLElement);
		await user.click(
			await screen.findByRole("menuitem", { name: /Forget host/ }),
		);
		await user.click(dialog().getByRole("button", { name: "Forget host" }));

		await user.type(await screen.findByLabelText("Password"), "pw");
		await user.click(screen.getByRole("button", { name: "Confirm" }));

		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
		expect(api.auth.confirm.mutate).toHaveBeenCalledWith({ password: "pw" });
		expect(api.knownHosts.remove.mutate).toHaveBeenCalledTimes(2);
		expect(api.knownHosts.remove.mutate).toHaveBeenLastCalledWith({
			host: "neo-host.lan",
			port: 22,
		});
	});

	it("confirms before forgetting a host", async () => {
		const user = userEvent.setup();
		api.knownHosts.remove.mutate.mockResolvedValue({ ok: true });
		renderAt("/settings/keys");
		await screen.findByText("neo-host.lan:22");
		const rows = await screen.findAllByRole("button", { name: "More actions" });
		await user.click(rows.at(-1) as HTMLElement);
		await user.click(
			await screen.findByRole("menuitem", { name: /Forget host/ }),
		);

		expect(await screen.findByText(/reinstalled/)).toBeTruthy();
		expect(api.knownHosts.remove.mutate).not.toHaveBeenCalled();

		await user.click(dialog().getByRole("button", { name: "Forget host" }));
		await waitFor(() =>
			expect(api.knownHosts.remove.mutate).toHaveBeenCalledWith({
				host: "neo-host.lan",
				port: 22,
			}),
		);
	});
});

describe("Keys & tokens: layout", () => {
	it("uses list rows below 720 px and a table from 720 px, with full-screen sheets on phone", async () => {
		const user = userEvent.setup();
		const viewport = mockViewport(false);
		renderAt("/settings/keys");
		await screen.findByText("id_neo_1");
		expect(document.querySelector(".rt-list")).not.toBeNull();
		expect(document.querySelector(".rt-table")).toBeNull();

		await user.click(
			await screen.findByRole("button", { name: "Generate key" }),
		);
		expect(screen.getByRole("dialog").getAttribute("data-phone")).toBe("full");
		await user.click(dialog().getByRole("button", { name: "Cancel" }));

		viewport.setDesktop(true);
		expect(document.querySelector(".rt-table")).not.toBeNull();
		expect(document.querySelector(".rt-list")).toBeNull();
	});
});

describe("Keys & tokens: the API tokens", () => {
	it("stands under the known hosts, headed API tokens", async () => {
		renderAt("/settings/keys");
		const tokens = await screen.findByRole("region", { name: "API tokens" });
		expect(tokens.id).toBe("api-tokens");
		expect(
			within(tokens).getByRole("heading", { name: "API tokens" }),
		).toBeTruthy();
		expect(await within(tokens).findByText("No API tokens")).toBeTruthy();
		const headings = screen
			.getAllByRole("heading", { level: 2 })
			.map((h) => h.textContent);
		expect(headings).toEqual(["SSH key vault", "Known hosts", "API tokens"]);
	});

	it("is scrolled to by /settings/keys#api-tokens, once more when the lists above are there", async () => {
		const scrolled: string[] = [];
		Element.prototype.scrollIntoView = function (this: Element) {
			scrolled.push(this.id);
		};
		let answer: (hosts: KnownHost[]) => void = () => {};
		api.knownHosts.list.query.mockReturnValue(
			new Promise((resolve) => {
				answer = resolve;
			}),
		);
		try {
			renderAt("/settings/keys#api-tokens");
			await waitFor(() => expect(scrolled).toEqual(["api-tokens"]));
			answer([host]);
			await waitFor(() =>
				expect(scrolled).toEqual(["api-tokens", "api-tokens"]),
			);
		} finally {
			Reflect.deleteProperty(Element.prototype, "scrollIntoView");
		}
	});

	it("takes the focus on arrival by /settings/keys#api-tokens", async () => {
		Element.prototype.scrollIntoView = () => {};
		try {
			renderAt("/settings/keys#api-tokens");
			const tokens = await screen.findByRole("region", { name: "API tokens" });
			await waitFor(() => expect(document.activeElement).toBe(tokens));
			expect(tokens.tabIndex).toBe(-1);
		} finally {
			Reflect.deleteProperty(Element.prototype, "scrollIntoView");
		}
	});

	// A desktop window says by its classes whether it is the one in front. Taking the focus raises a window, so a page that
	// only comes back after a reload, behind another app, leaves the focus where the owner had it.
	it.each([
		{ frame: "wm-win", takes: false, where: "behind another window" },
		{ frame: "wm-win is-focus", takes: true, where: "in front" },
	])(
		"takes the focus: $takes, in a window $where",
		async ({ frame, takes }) => {
			const scrolled: string[] = [];
			Element.prototype.scrollIntoView = function (this: Element) {
				scrolled.push(this.id);
			};
			try {
				renderAt("/settings/keys#api-tokens", frame);
				const tokens = await screen.findByRole("region", {
					name: "API tokens",
				});
				await waitFor(() => expect(scrolled).not.toEqual([]));
				expect(document.activeElement === tokens).toBe(takes);
			} finally {
				Reflect.deleteProperty(Element.prototype, "scrollIntoView");
			}
		},
	);

	it.each(["wheel", "touchmove", "pointerdown", "keydown"])(
		"is not pulled back to when a list arrives late, after a %s of the user",
		async (input) => {
			const scrolled: string[] = [];
			Element.prototype.scrollIntoView = function (this: Element) {
				scrolled.push(this.id);
			};
			let answer: (hosts: KnownHost[]) => void = () => {};
			api.knownHosts.list.query.mockReturnValue(
				new Promise((resolve) => {
					answer = resolve;
				}),
			);
			try {
				renderAt("/settings/keys#api-tokens");
				await waitFor(() => expect(scrolled).not.toEqual([]));
				// the router scrolls to the fragment once by itself; let that pass
				await new Promise((resolve) => setTimeout(resolve, 50));
				const before = scrolled.length;
				document.body.dispatchEvent(new Event(input, { bubbles: true }));
				answer([host]);
				await screen.findByText("neo-host.lan:22");
				expect(scrolled).toHaveLength(before);
			} finally {
				Reflect.deleteProperty(Element.prototype, "scrollIntoView");
			}
		},
	);

	it("is not scrolled to without the fragment", async () => {
		const scroll = vi.fn();
		Element.prototype.scrollIntoView = scroll;
		try {
			renderAt("/settings/keys");
			await screen.findByText("neo-host.lan:22");
			expect(scroll).not.toHaveBeenCalled();
		} finally {
			Reflect.deleteProperty(Element.prototype, "scrollIntoView");
		}
	});
});

describe("Settings section list", () => {
	it("redirects /settings to Appearance & Dock on desktop", async () => {
		const router = renderAt("/settings");
		await waitFor(() =>
			expect(router.state.location.pathname).toBe("/settings/appearance"),
		);
	});

	it("lists Keys & tokens on the phone and opens it", async () => {
		const user = userEvent.setup();
		mockViewport(false);
		const router = renderAt("/settings");
		await user.click(await screen.findByText("Keys & tokens"));
		await waitFor(() =>
			expect(router.state.location.pathname).toBe("/settings/keys"),
		);
	});
});
