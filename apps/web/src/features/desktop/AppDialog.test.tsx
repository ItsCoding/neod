import type { DesktopApp, UrlContext } from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";
import { ToastProvider } from "@/components/ui/toast";
import {
	address as signInAddress,
	list as signInList,
} from "@/features/app-access/fixtures";
import { ConfirmProvider } from "@/features/auth/ConfirmDialog";
import { confirmRequiredError, trpcError } from "@/test/errors";
import { AppDialog } from "./AppDialog";

// The dialog is typed into character by character; on a loaded machine that outlasts the default 5 s.
vi.setConfig({ testTimeout: 20_000 });

const mocks = vi.hoisted(() => ({
	features: vi.fn(),
	check: vi.fn(),
	create: vi.fn(),
	update: vi.fn(),
	sources: vi.fn(),
	addInternal: vi.fn(),
	confirm: vi.fn(),
	totp: vi.fn(),
	signInList: vi.fn(),
	signInGet: vi.fn(),
}));
vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		features: { list: { query: mocks.features } },
		totp: { status: { query: mocks.totp } },
		auth: { confirm: { mutate: mocks.confirm } },
		network: {
			gateway: {
				route: {
					list: { query: mocks.signInList },
					get: { query: mocks.signInGet },
				},
			},
		},
		desktop: {
			apps: {
				check: { mutate: mocks.check },
				create: { mutate: mocks.create },
				update: { mutate: mocks.update },
			},
			sources: { list: { query: mocks.sources } },
		},
		stacks: { publishing: { addInternal: { mutate: mocks.addInternal } } },
	},
}));

const ctx: UrlContext = {
	zone: "lab.example.test",
	panelOrigins: ["https://neo.lab.example.test"],
	routes: [{ routeId: "aaaaaaaaaaaa", label: "wiki" }],
};

const CHECK = {
	ip: "192.168.1.50",
	port: 8123,
	scheme: "http" as const,
	hostname: "192.168.1.50",
	resolved: null,
	tcp: "ok" as const,
	certificate: null,
};
const SAVED: DesktopApp = {
	id: "dddddddddddd",
	title: "Home",
	url: "http://192.168.1.50:8123",
	icon: { kind: "builtin", name: "globe" },
	route: null,
	createdAt: 1,
	updatedAt: 1,
};

function renderDialog(
	props: Partial<Parameters<typeof AppDialog>[0]> = {},
	onClose = vi.fn(),
	onSaved = vi.fn(),
) {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	render(
		<QueryClientProvider client={client}>
			<ToastProvider>
				<ConfirmProvider>
					<AppDialog
						app={null}
						url={ctx}
						onClose={onClose}
						onSaved={onSaved}
						{...props}
					/>
				</ConfirmProvider>
			</ToastProvider>
		</QueryClientProvider>,
	);
	return { onClose, onSaved };
}

const name = () => screen.getByLabelText("Name");
const address = () => screen.getByLabelText("Address");
const primary = (label: string | RegExp) =>
	screen.getByRole("button", { name: label });

beforeEach(() => {
	for (const m of Object.values(mocks)) m.mockReset();
	mocks.features.mockResolvedValue([
		"desktop",
		"desktop.services",
		"gateway",
		"docker",
	]);
	mocks.totp.mockResolvedValue({ enabled: false });
	mocks.confirm.mockResolvedValue({ csrfToken: "c" });
	mocks.check.mockResolvedValue(CHECK);
	mocks.create.mockResolvedValue(SAVED);
	mocks.update.mockResolvedValue(SAVED);
	mocks.sources.mockResolvedValue({
		publicNames: [],
		direct: [],
		candidates: [],
	});
});

async function fillDevice(user: ReturnType<typeof userEvent.setup>) {
	await user.type(name(), "Home Assistant");
	await user.type(address(), "http://192.168.1.50:8123");
}

describe("Add app: the address as it is typed", () => {
	it("says what an external address, an address of neod and a home device will do", async () => {
		const user = userEvent.setup();
		renderDialog();
		await user.type(address(), "https://example.org/");
		expect(screen.getByText(/Opens in a new browser tab/)).toBeTruthy();
		await user.clear(address());
		await user.type(address(), "https://wiki.lab.example.test/");
		expect(screen.getByText(/Adds a shortcut to wiki/)).toBeTruthy();
		await user.clear(address());
		await user.type(address(), "http://192.168.1.50:8123");
		expect(screen.getByText(/A device on your home network/)).toBeTruthy();
		expect(screen.getByText("How should it open?")).toBeTruthy();
	}, 20_000);

	it.each([
		["https://neo.lab.example.test/", /That is neod itself/],
		["javascript:alert(1)", /./],
		["data:text/html,x", /./],
		["http://127.0.0.1:8080/", /./],
		["http://169.254.169.254/latest", /./],
		["https://user:pw@example.org/", /./],
	])(
		"%s is refused with a reason and cannot be saved",
		async (input, message) => {
			const user = userEvent.setup();
			const { onSaved } = renderDialog();
			await user.type(name(), "X");
			await user.type(address(), input);
			expect(screen.getByText(message, { selector: ".err" })).toBeTruthy();
			const add = primary("Add app") as HTMLButtonElement;
			expect(add.disabled).toBe(true);
			await user.click(add);
			expect(mocks.create).not.toHaveBeenCalled();
			expect(mocks.check).not.toHaveBeenCalled();
			expect(onSaved).not.toHaveBeenCalled();
			// and no routing options are offered for it
			expect(screen.queryByText("How should it open?")).toBeNull();
		},
	);

	it("a name and an address are needed", async () => {
		const user = userEvent.setup();
		renderDialog();
		expect((primary("Add app") as HTMLButtonElement).disabled).toBe(true);
		await user.type(name(), "Docs");
		expect((primary("Add app") as HTMLButtonElement).disabled).toBe(true);
		await user.type(address(), "https://example.org/");
		expect((primary("Add app") as HTMLButtonElement).disabled).toBe(false);
	});
});

describe("Add app: a link", () => {
	it("creates it with the chosen icon and pins it by default", async () => {
		const user = userEvent.setup();
		const { onSaved, onClose } = renderDialog();
		await user.type(name(), "  Docs ");
		await user.type(address(), "https://example.org/docs");
		await user.click(screen.getByRole("button", { name: "server" }));
		await user.click(primary("Add app"));
		await vi.waitFor(() => expect(mocks.create).toHaveBeenCalledOnce());
		expect(mocks.create).toHaveBeenCalledWith({
			title: "Docs",
			url: "https://example.org/docs",
			icon: { kind: "builtin", name: "server" },
		});
		await vi.waitFor(() =>
			expect(onSaved).toHaveBeenCalledWith(SAVED, true, "window"),
		);
		expect(onClose).toHaveBeenCalled();
		expect(mocks.check).not.toHaveBeenCalled();
	});

	it("'Pin to the Dock' can be switched off", async () => {
		const user = userEvent.setup();
		const { onSaved } = renderDialog();
		await user.type(name(), "Docs");
		await user.type(address(), "https://example.org/");
		await user.click(screen.getByRole("checkbox", { name: "Pin to the Dock" }));
		await user.click(primary("Add app"));
		await vi.waitFor(() =>
			expect(onSaved).toHaveBeenCalledWith(SAVED, false, "window"),
		);
	});

	it("shows the server's words when it refuses, and stays open", async () => {
		const user = userEvent.setup();
		const { onClose } = renderDialog();
		mocks.create.mockRejectedValue(
			trpcError("That is a cloud metadata address", "INVALID"),
		);
		await user.type(name(), "X");
		await user.type(address(), "https://example.org/");
		await user.click(primary("Add app"));
		expect(await screen.findByText(/cloud metadata address/)).toBeTruthy();
		expect(onClose).not.toHaveBeenCalled();
	});
});

describe("Add app: routing a device through neod", () => {
	it("offers 'Route through neod' by default, with a name from the app's name and the desktop-only choice", async () => {
		const user = userEvent.setup();
		renderDialog();
		await fillDevice(user);
		expect(
			(
				screen.getByRole("radio", {
					name: /Route through neo/,
				}) as HTMLInputElement
			).checked,
		).toBe(true);
		expect(
			(screen.getByLabelText("Name of the address") as HTMLInputElement).value,
		).toBe("home-assistant");
		expect(
			screen.getByText("https://home-assistant.lab.example.test"),
		).toBeTruthy();
		expect(
			(screen.getByLabelText("Who may open it") as HTMLSelectElement).value,
		).toBe("neo");
		// nothing is dialled or saved until the owner asks
		expect(mocks.check).not.toHaveBeenCalled();
	});

	it("the address must be checked first; the check shows where the route would point, then Add app saves it", async () => {
		const user = userEvent.setup();
		const { onSaved } = renderDialog();
		await fillDevice(user);
		expect(screen.queryByRole("button", { name: "Add app" })).toBeNull();
		await user.click(primary("Check address"));
		expect(await screen.findByText(/Routes to 192.168.1.50:8123/)).toBeTruthy();
		expect(mocks.check).toHaveBeenCalledWith({
			url: "http://192.168.1.50:8123",
		});

		await user.click(primary("Add app"));
		await vi.waitFor(() => expect(mocks.create).toHaveBeenCalledOnce());
		expect(mocks.create).toHaveBeenCalledWith({
			title: "Home Assistant",
			url: "http://192.168.1.50:8123",
			icon: { kind: "favicon" },
			route: {
				label: "home-assistant",
				auth: "neo",
				access: { kind: "any" },
				tlsInsecure: false,
			},
		});
		await vi.waitFor(() => expect(onSaved).toHaveBeenCalled());
	});

	it("changing the address after a check asks for a new check", async () => {
		const user = userEvent.setup();
		renderDialog();
		await fillDevice(user);
		await user.click(primary("Check address"));
		await screen.findByText(/Routes to/);
		await user.type(address(), "/x");
		expect(screen.queryByRole("button", { name: "Add app" })).toBeNull();
		expect(primary("Check address")).toBeTruthy();
	});

	it("'Open in a browser tab' needs no check and sends no route", async () => {
		const user = userEvent.setup();
		renderDialog();
		await fillDevice(user);
		await user.click(
			screen.getByRole("radio", { name: /Open in a browser tab/ }),
		);
		await user.click(primary("Add app"));
		await vi.waitFor(() => expect(mocks.create).toHaveBeenCalledOnce());
		expect(mocks.create.mock.calls[0]?.[0]).not.toHaveProperty("route");
		expect(mocks.check).not.toHaveBeenCalled();
	});

	it("'Anyone who can reach the address' asks which networks", async () => {
		const user = userEvent.setup();
		renderDialog();
		await fillDevice(user);
		expect(screen.queryByLabelText("From which networks")).toBeNull();
		await user.selectOptions(screen.getByLabelText("Who may open it"), "none");
		await user.selectOptions(
			screen.getByLabelText("From which networks"),
			"lan",
		);
		await user.click(primary("Check address"));
		await screen.findByText(/Routes to/);
		await user.click(primary("Add app"));
		await vi.waitFor(() => expect(mocks.create).toHaveBeenCalledOnce());
		expect(mocks.create.mock.calls[0]?.[0].route).toMatchObject({
			auth: "none",
			access: { kind: "lan" },
		});
	});

	it("an untrusted certificate suggests the self-signed option, which is then sent", async () => {
		const user = userEvent.setup();
		renderDialog();
		await user.type(name(), "NAS");
		await user.type(address(), "https://nas.local:5001");
		expect(screen.getByRole("checkbox", { name: /self-signed/ })).toBeTruthy();
		mocks.check.mockResolvedValue({
			...CHECK,
			scheme: "https",
			port: 5001,
			hostname: "nas.local",
			resolved: ["192.168.1.50"],
			certificate: "untrusted",
		});
		await user.click(primary("Check address"));
		expect(await screen.findByText(/certificate is not trusted/)).toBeTruthy();
		expect(screen.getByText(/from nas.local/)).toBeTruthy();
		await user.click(screen.getByRole("button", { name: "Accept it" }));
		expect(
			(
				screen.getByRole("checkbox", {
					name: /self-signed/,
				}) as HTMLInputElement
			).checked,
		).toBe(true);
		await user.click(primary("Add app"));
		await vi.waitFor(() => expect(mocks.create).toHaveBeenCalledOnce());
		expect(mocks.create.mock.calls[0]?.[0].route.tlsInsecure).toBe(true);
	});

	it("the self-signed option is offered for https only", async () => {
		const user = userEvent.setup();
		renderDialog();
		await fillDevice(user);
		expect(screen.queryByRole("checkbox", { name: /self-signed/ })).toBeNull();
	});

	it("a name already in use, or one the rules refuse, blocks the check", async () => {
		const user = userEvent.setup();
		renderDialog();
		await fillDevice(user);
		const label = screen.getByLabelText("Name of the address");
		await user.clear(label);
		await user.type(label, "wiki");
		expect(screen.getByText("That name is already in use")).toBeTruthy();
		expect((primary("Check address") as HTMLButtonElement).disabled).toBe(true);
		await user.clear(label);
		await user.type(label, "neo");
		expect(screen.getByText(/reserved/)).toBeTruthy();
		await user.clear(label);
		await user.type(label, "NAS!");
		expect((primary("Check address") as HTMLButtonElement).disabled).toBe(true);
		await user.clear(label);
		await user.type(label, "nas");
		expect((primary("Check address") as HTMLButtonElement).disabled).toBe(
			false,
		);
	});

	it("a refused target shows the server's reason and nothing is saved", async () => {
		const user = userEvent.setup();
		renderDialog();
		await user.type(name(), "Me");
		await user.type(address(), "http://192.168.1.2:8080");
		mocks.check.mockRejectedValue(
			trpcError("That address belongs to this host", "INVALID"),
		);
		await user.click(primary("Check address"));
		expect(
			await screen.findByText("That address belongs to this host"),
		).toBeTruthy();
		expect(mocks.create).not.toHaveBeenCalled();
		expect(screen.queryByRole("button", { name: "Add app" })).toBeNull();
	});

	it("a device that does not answer is a warning: it can still be saved", async () => {
		const user = userEvent.setup();
		renderDialog();
		await fillDevice(user);
		mocks.check.mockResolvedValue({ ...CHECK, tcp: "refused" });
		await user.click(primary("Check address"));
		expect(await screen.findByText(/does not answer/)).toBeTruthy();
		expect(primary("Add app")).toBeTruthy();
	});

	it("the confirm step: an old login opens the confirm dialog first, the check then runs again", async () => {
		const user = userEvent.setup();
		renderDialog();
		await fillDevice(user);
		mocks.check.mockImplementation(async () => {
			if (!mocks.confirm.mock.calls.length) throw confirmRequiredError();
			return CHECK;
		});
		await user.click(primary("Check address"));
		const dialog = await screen.findByRole("dialog", {
			name: "Confirm it's you",
		});
		fireEvent.change(screen.getByLabelText("Password"), {
			target: { value: "pw" },
		});
		fireEvent.click(
			screen.getByRole("button", { name: /Confirm|Continue|Sign in/ }),
		);
		await vi.waitFor(() => expect(mocks.check).toHaveBeenCalledTimes(2));
		await vi.waitFor(() => expect(dialog.isConnected).toBe(false));
		expect(await screen.findByText(/Routes to/)).toBeTruthy();
	});

	it("cancelling the confirm dialog shows no error", async () => {
		const user = userEvent.setup();
		renderDialog();
		await fillDevice(user);
		mocks.check.mockRejectedValue(confirmRequiredError());
		await user.click(primary("Check address"));
		await screen.findByRole("dialog", { name: "Confirm it's you" });
		fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
		await vi.waitFor(() =>
			expect(
				screen.queryByRole("dialog", { name: "Confirm it's you" }),
			).toBeNull(),
		);
		await vi.waitFor(() =>
			expect((primary("Check address") as HTMLButtonElement).disabled).toBe(
				false,
			),
		);
		expect(screen.queryByText(/Confirm your password to/)).toBeNull();
		expect(screen.queryByText("Not saved")).toBeNull();
		expect(mocks.check).toHaveBeenCalledTimes(1);
	});

	it("without the desktop services there is no routing at all", async () => {
		mocks.features.mockResolvedValue(["desktop"]);
		const user = userEvent.setup();
		renderDialog();
		await vi.waitFor(() => expect(mocks.features).toHaveBeenCalled());
		await fillDevice(user);
		await vi.waitFor(() =>
			expect(screen.getByText(/A device on your home network/)).toBeTruthy(),
		);
		expect(screen.queryByText("How should it open?")).toBeNull();
		await user.click(primary("Add app"));
		await vi.waitFor(() => expect(mocks.create).toHaveBeenCalledOnce());
		expect(mocks.create.mock.calls[0]?.[0]).not.toHaveProperty("route");
	});
});

describe("Add app: stacks that could get an address", () => {
	it("a cancelled password for 'Make available' shows no error", async () => {
		const user = userEvent.setup();
		mocks.sources.mockResolvedValue({
			publicNames: [],
			direct: [],
			candidates: [{ stack: "media_server", service: "web", port: 8096 }],
		});
		mocks.addInternal.mockRejectedValue(confirmRequiredError());
		renderDialog();
		const make = async () =>
			screen.getByRole("button", {
				name: "Make available in the desktop",
			}) as HTMLButtonElement;
		await screen.findByText("From your stacks");
		await user.click(await make());
		await screen.findByRole("dialog", { name: "Confirm it's you" });
		fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
		await vi.waitFor(async () => expect((await make()).disabled).toBe(false));
		expect(screen.queryByText(/Confirm your password to/)).toBeNull();
		expect(document.body.textContent).not.toContain("cancelled");
	});

	it("lists them and 'Make available' publishes with auth neod (the confirm step applies)", async () => {
		const user = userEvent.setup();
		mocks.sources.mockResolvedValue({
			publicNames: [],
			direct: [],
			candidates: [{ stack: "media_server", service: "web", port: 8096 }],
		});
		mocks.addInternal.mockResolvedValue({});
		renderDialog();
		expect(await screen.findByText("From your stacks")).toBeTruthy();
		await user.click(
			screen.getByRole("button", { name: "Make available in the desktop" }),
		);
		await vi.waitFor(() => expect(mocks.addInternal).toHaveBeenCalledOnce());
		expect(mocks.addInternal).toHaveBeenCalledWith({
			name: "media_server",
			label: "media-server",
			service: "web",
			port: 8096,
			access: { kind: "any" },
			auth: "neo",
		});
		expect(mocks.sources).toHaveBeenCalledWith({ candidates: true });
	});

	it("shows nothing when no stack qualifies", async () => {
		renderDialog();
		await vi.waitFor(() => expect(mocks.sources).toHaveBeenCalled());
		expect(screen.queryByText("From your stacks")).toBeNull();
	});
});

describe("Edit app", () => {
	const ROUTED: DesktopApp = {
		...SAVED,
		icon: { kind: "favicon" },
		title: "Home Assistant",
		route: {
			routeId: "cccccccccccc",
			label: "nas",
			origin: "https://nas.lab.example.test",
			auth: "neo",
			access: { kind: "any" },
			tlsInsecure: false,
			ip: "192.168.1.50",
			port: 8123,
			scheme: "http",
			disabled: null,
		},
	};

	it("'Use the app's own icon' is on for an app with the favicon marker; saving keeps it", async () => {
		const user = userEvent.setup();
		renderDialog({ app: ROUTED });
		const own = await screen.findByRole("checkbox", {
			name: /Use the app's own icon/,
		});
		expect((own as HTMLInputElement).checked).toBe(true);
		// the picker is not needed while it is on
		expect(screen.queryByRole("button", { name: "server" })).toBeNull();
		await user.click(primary("Save"));
		await vi.waitFor(() => expect(mocks.update).toHaveBeenCalledOnce());
		expect(mocks.update.mock.calls[0]?.[0].icon).toEqual({ kind: "favicon" });
	});

	it("an app that asks for sign-in with neod keeps it: saved as it is, and not to be changed here", async () => {
		const user = userEvent.setup();
		renderDialog({
			app: {
				...ROUTED,
				route: ROUTED.route && { ...ROUTED.route, auth: "login" },
			},
		});
		const who = (await screen.findByLabelText(
			"Who may open it",
		)) as HTMLSelectElement;
		expect([who.disabled, who.value]).toEqual([true, "login"]);
		await user.click(primary("Save"));
		await vi.waitFor(() => expect(mocks.update).toHaveBeenCalledOnce());
		expect(mocks.update.mock.calls[0]?.[0].route.auth).toBe("login");
	});

	it("switching it off and picking a glyph stores that built-in icon, which wins over the picture", async () => {
		const user = userEvent.setup();
		renderDialog({ app: ROUTED });
		await user.click(
			await screen.findByRole("checkbox", { name: /Use the app's own icon/ }),
		);
		await user.click(screen.getByRole("button", { name: "server" }));
		await user.click(primary("Save"));
		await vi.waitFor(() => expect(mocks.update).toHaveBeenCalledOnce());
		expect(mocks.update.mock.calls[0]?.[0].icon).toEqual({
			kind: "builtin",
			name: "server",
		});
	});

	it("'Open in' is Desktop window by default; Browser tab is handed to onSaved, and a stored choice shows", async () => {
		const user = userEvent.setup();
		const { onSaved } = renderDialog({ app: ROUTED });
		const select = (await screen.findByLabelText(
			"Open in",
		)) as HTMLSelectElement;
		expect(select.value).toBe("window");
		expect([...select.options].map((o) => [o.value, o.textContent])).toEqual([
			["window", "Desktop window"],
			["tab", "Browser tab"],
		]);
		await user.selectOptions(select, "tab");
		await user.click(primary("Save"));
		await vi.waitFor(() =>
			expect(onSaved).toHaveBeenCalledWith(SAVED, false, "tab"),
		);
	});

	it("a stored 'Browser tab' choice is what the control starts with", async () => {
		renderDialog({ app: ROUTED, openIn: "tab" });
		expect(
			((await screen.findByLabelText("Open in")) as HTMLSelectElement).value,
		).toBe("tab");
	});

	it("a plain link has no such control", async () => {
		renderDialog({
			app: { ...SAVED, url: "https://example.org/" },
			openIn: "tab",
		});
		await screen.findByLabelText("Name");
		expect(screen.queryByLabelText("Open in")).toBeNull();
	});

	it("an app that chose another glyph earlier has the box off", async () => {
		renderDialog({
			app: { ...ROUTED, icon: { kind: "builtin", name: "server" } },
		});
		const own = await screen.findByRole("checkbox", {
			name: /Use the app's own icon/,
		});
		expect((own as HTMLInputElement).checked).toBe(false);
		expect(screen.getByRole("button", { name: "server" })).toBeTruthy();
	});

	it("a plain link has no such box: it has no device to ask for an icon; the globe there stays 'no choice'", async () => {
		const user = userEvent.setup();
		renderDialog({
			app: { ...SAVED, icon: { kind: "favicon" }, url: "https://example.org/" },
		});
		expect(
			screen.queryByRole("checkbox", { name: /Use the app's own icon/ }),
		).toBeNull();
		await user.click(primary("Save"));
		await vi.waitFor(() => expect(mocks.update).toHaveBeenCalledOnce());
		expect(mocks.update.mock.calls[0]?.[0].icon).toEqual({ kind: "favicon" });
	});

	it("the globe is a real choice for a routed app: switching the box off and keeping the globe stores it", async () => {
		const user = userEvent.setup();
		renderDialog({ app: ROUTED });
		await user.click(
			await screen.findByRole("checkbox", { name: /Use the app's own icon/ }),
		);
		// the picker starts on the globe
		expect(
			screen
				.getByRole("button", { name: "globe" })
				.getAttribute("aria-pressed"),
		).toBe("true");
		await user.click(primary("Save"));
		await vi.waitFor(() => expect(mocks.update).toHaveBeenCalledOnce());
		expect(mocks.update.mock.calls[0]?.[0].icon).toEqual({
			kind: "builtin",
			name: "globe",
		});
	});

	it("a stored globe on a routed app is a choice: reopening shows the box off", async () => {
		renderDialog({
			app: { ...ROUTED, icon: { kind: "builtin", name: "globe" } },
		});
		const own = await screen.findByRole("checkbox", {
			name: /Use the app's own icon/,
		});
		expect((own as HTMLInputElement).checked).toBe(false);
	});

	it("renaming a routed app sends the new name only, without a new check", async () => {
		const user = userEvent.setup();
		const { onSaved } = renderDialog({ app: ROUTED });
		await user.clear(name());
		await user.type(name(), "HA");
		await user.click(primary("Save"));
		await vi.waitFor(() => expect(mocks.update).toHaveBeenCalledOnce());
		const sent = mocks.update.mock.calls[0]?.[0];
		expect(sent).toMatchObject({ id: "dddddddddddd", title: "HA" });
		expect(sent).not.toHaveProperty("url");
		// the route is kept as it is, so the confirm step is not touched
		expect(sent.route).toMatchObject({ label: "nas", auth: "neo" });
		await vi.waitFor(() =>
			expect(onSaved).toHaveBeenCalledWith(SAVED, false, "window"),
		);
	});

	it("moving the address asks for a new check before saving", async () => {
		const user = userEvent.setup();
		renderDialog({ app: ROUTED });
		await user.clear(address());
		await user.type(address(), "http://192.168.1.51:8123");
		expect(screen.queryByRole("button", { name: "Save" })).toBeNull();
		await user.click(primary("Check address"));
		await screen.findByText(/Routes to/);
		await user.click(primary("Save"));
		await vi.waitFor(() => expect(mocks.update).toHaveBeenCalledOnce());
		expect(mocks.update.mock.calls[0]?.[0]).toMatchObject({
			url: "http://192.168.1.51:8123",
		});
	});

	it("'Open in a browser tab' stops routing: the update sends route null", async () => {
		const user = userEvent.setup();
		renderDialog({ app: ROUTED });
		await user.click(
			await screen.findByRole("radio", { name: /Open in a browser tab/ }),
		);
		await user.click(primary("Save"));
		await vi.waitFor(() => expect(mocks.update).toHaveBeenCalledOnce());
		expect(mocks.update.mock.calls[0]?.[0].route).toBeNull();
	});

	it("an unrouted link says nothing about routes it did not have", async () => {
		const user = userEvent.setup();
		renderDialog({ app: { ...SAVED, url: "https://example.org/" } });
		await user.clear(name());
		await user.type(name(), "Renamed");
		await user.click(primary("Save"));
		await vi.waitFor(() => expect(mocks.update).toHaveBeenCalledOnce());
		expect(mocks.update.mock.calls[0]?.[0]).not.toHaveProperty("route");
	});
});

describe("Edit app: sign-in for apps (app-login)", () => {
	const routed: DesktopApp = {
		...SAVED,
		route: {
			routeId: "cccccccccccc",
			label: "nas",
			origin: "https://nas.lab.example.test",
			auth: "neo",
			access: { kind: "any" },
			tlsInsecure: false,
			ip: "192.168.1.50",
			port: 8123,
			scheme: "http",
			disabled: null,
		},
	};
	const stored = () =>
		signInAddress({
			id: "cccccccccccc",
			label: "nas",
			owner: { kind: "app", id: SAVED.id },
			auth: "login",
			ports: { seen: false, direct: [] },
		});

	beforeEach(() => {
		mocks.features.mockResolvedValue([
			"desktop",
			"desktop.services",
			"gateway",
			"app-login",
		]);
		mocks.signInList.mockImplementation(async () => signInList(stored()));
		mocks.signInGet.mockImplementation(async () => stored());
	});

	it("shows the badges and the sign-in settings instead of the choice", async () => {
		renderDialog({ app: routed });
		expect(
			await screen.findByRole("button", { name: "Sign-in settings" }),
		).toBeTruthy();
		expect(
			await screen.findByRole("button", { name: "Sign in with neod" }),
		).toBeTruthy();
		expect(
			screen.queryByRole("combobox", { name: "Who may open it" }),
		).toBeNull();
		await userEvent
			.setup()
			.click(screen.getByRole("button", { name: "Sign-in settings" }));
		expect(
			await screen.findByRole("dialog", { name: "Edit nas" }),
		).toBeTruthy();
	});

	it("saving after the sign-in dialog keeps what it saved", async () => {
		const user = userEvent.setup();
		// the list of apps still says "neo": the sign-in was saved after this dialog opened
		renderDialog({ app: routed });
		await screen.findByRole("button", { name: "Sign-in settings" });
		await user.clear(name());
		await user.type(name(), "Renamed");
		await user.click(primary("Save"));
		await vi.waitFor(() => expect(mocks.update).toHaveBeenCalledOnce());
		expect(mocks.update.mock.calls[0]?.[0].route.auth).toBe("login");
	});

	it("saves nothing when what the address asks cannot be read", async () => {
		const user = userEvent.setup();
		mocks.signInGet.mockRejectedValue(
			trpcError("No such address", "NOT_FOUND"),
		);
		renderDialog({ app: routed });
		await screen.findByRole("button", { name: "Sign-in settings" });
		await user.click(primary("Save"));
		expect(await screen.findByText("No such address")).toBeTruthy();
		expect(mocks.update).not.toHaveBeenCalled();
	});

	it("a removal the sign-in asks the password for: cancelled, it shows no error and advises nothing", async () => {
		const user = userEvent.setup();
		mocks.update.mockImplementation(async (input) => {
			if (!input.widen)
				throw trpcError(
					"nas asks for sign-in with neod, and an address made after this change would be open. Send widen: true (your password is asked), or open nas itself first with `sudo neo gateway route-auth nas none` on the server.",
					"INVALID",
				);
			return routed;
		});
		renderDialog({ app: routed });
		await user.click(
			await screen.findByRole("radio", { name: /Open in a browser tab/ }),
		);
		await user.click(primary("Save"));
		await screen.findByRole("dialog", { name: "Confirm it's you" });
		fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
		await vi.waitFor(() =>
			expect(
				screen.queryByRole("dialog", { name: "Confirm it's you" }),
			).toBeNull(),
		);
		// the refusal has arrived at the dialog by now
		await new Promise((resolve) => setTimeout(resolve, 100));
		expect(screen.queryByText("Not saved")).toBeNull();
		expect(document.body.textContent).not.toContain("Send widen");
		expect(document.body.textContent).not.toContain("No sign-in at neod");
		expect(mocks.update).toHaveBeenCalledOnce();
	});

	it("an address that is not reached is reported without advice to open the app", async () => {
		const user = userEvent.setup();
		mocks.update.mockRejectedValue(
			trpcError("192.168.1.50 does not answer.", "BAD_REQUEST"),
		);
		renderDialog({ app: routed });
		await user.click(
			await screen.findByRole("radio", { name: /Open in a browser tab/ }),
		);
		await user.click(primary("Save"));
		expect(
			await screen.findByText("192.168.1.50 does not answer."),
		).toBeTruthy();
		expect(document.body.textContent).not.toContain("No sign-in at neod");
	});

	it("keeps the choice for a new app and for an app without the feature", async () => {
		mocks.features.mockResolvedValue([
			"desktop",
			"desktop.services",
			"gateway",
		]);
		renderDialog({ app: routed });
		expect(await screen.findByLabelText("Who may open it")).toBeTruthy();
		expect(
			screen.queryByRole("button", { name: "Sign-in settings" }),
		).toBeNull();
		expect(mocks.signInList).not.toHaveBeenCalled();
	});
});

describe("Edit app: accessibility of the icon and Open in controls", () => {
	it("has no violations for a routed app", async () => {
		const routed: DesktopApp = {
			...SAVED,
			route: {
				routeId: "cccccccccccc",
				label: "nas",
				origin: "https://nas.lab.example.test",
				auth: "neo",
				access: { kind: "any" },
				tlsInsecure: false,
				ip: "192.168.1.50",
				port: 8123,
				scheme: "http",
				disabled: null,
			},
		};
		renderDialog({ app: routed });
		await screen.findByLabelText("Open in");
		expect((await axe(screen.getByRole("dialog"))).violations).toEqual([]);
	});
});

describe("Add and edit app: a save that would open an app beside its sign-in", () => {
	const WHAT =
		"wiki.lab.example.test asks for sign-in with neod, and nas would be open beside it";
	const refusing = async (input: { widen?: boolean }) => {
		if (!input.widen)
			throw trpcError(
				`${WHAT}. Send widen: true (your password is asked), or switch that sign-in off first.`,
				"INVALID",
			);
		return SAVED;
	};

	/** The question names what would open; after the password the same call runs once more, with `widen`. */
	async function confirms(
		user: ReturnType<typeof userEvent.setup>,
		call: typeof mocks.create,
	) {
		const question = await screen.findByRole("dialog", {
			name: "Confirm it's you",
		});
		expect(within(question).getByText(`${WHAT}.`)).toBeTruthy();
		expect(call).toHaveBeenCalledTimes(1);
		await user.type(within(question).getByLabelText("Password"), "pw");
		await user.click(within(question).getByRole("button", { name: "Confirm" }));
		await vi.waitFor(() => expect(call).toHaveBeenCalledTimes(2));
		expect(call.mock.calls[1]?.[0]).toEqual({
			...(call.mock.calls[0]?.[0] as object),
			widen: true,
		});
	}

	it("a new app", async () => {
		mocks.create.mockImplementation(refusing);
		const user = userEvent.setup();
		const { onSaved } = renderDialog();
		await fillDevice(user);
		await user.click(primary("Check address"));
		await screen.findByText(/Routes to 192.168.1.50:8123/);
		await user.click(primary("Add app"));
		await confirms(user, mocks.create);
		await vi.waitFor(() => expect(onSaved).toHaveBeenCalledOnce());
	});

	it("a change of a routed app", async () => {
		mocks.update.mockImplementation(refusing);
		const user = userEvent.setup();
		const { onSaved } = renderDialog({
			app: {
				...SAVED,
				route: {
					routeId: "cccccccccccc",
					label: "nas",
					origin: "https://nas.lab.example.test",
					auth: "neo",
					access: { kind: "any" },
					tlsInsecure: false,
					ip: "192.168.1.50",
					port: 8123,
					scheme: "http",
					disabled: null,
				},
			},
		});
		await user.click(await screen.findByRole("button", { name: "Save" }));
		await confirms(user, mocks.update);
		await vi.waitFor(() => expect(onSaved).toHaveBeenCalledOnce());
	});

	it("a stack's service made available in the desktop", async () => {
		mocks.sources.mockResolvedValue({
			publicNames: [],
			direct: [],
			candidates: [{ stack: "media", service: "web", port: 8096 }],
		});
		mocks.addInternal.mockImplementation(refusing);
		const user = userEvent.setup();
		renderDialog();
		await user.click(
			await screen.findByRole("button", {
				name: "Make available in the desktop",
			}),
		);
		await confirms(user, mocks.addInternal);
	});
});
