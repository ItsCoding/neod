import {
	APP_IDS,
	APP_LABELS,
	type AppId,
	CODE_LEVEL_GONE,
	LAN_KEEPS_PASSWORD,
	type Level,
	NETWORKS,
	type Network,
	PASSKEY_ONLY_INACTIVE,
	PASSKEY_ONLY_NEEDS_PASSKEY,
	PASSKEY_ONLY_SUGGESTED,
	PASSWORDLESS_OVERRIDES,
	type Policy,
	PRESET,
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
import { confirmRequiredError, trpcError } from "@/test/errors";
import { mockViewport } from "@/test/media";
import { AccessPage } from "./AccessPage";

const api = vi.hoisted(() => ({
	auth: { confirm: { mutate: vi.fn() } },
	features: { list: { query: vi.fn() } },
	totp: { status: { query: vi.fn() } },
	passkeys: { list: { query: vi.fn() } },
	access: {
		policy: { query: vi.fn() },
		mine: { query: vi.fn() },
		save: { mutate: vi.fn() },
	},
	approvals: {
		note: { query: vi.fn() },
		dismissNote: { mutate: vi.fn() },
	},
}));
vi.mock("@/lib/trpc", () => ({ trpcClient: api }));

const clone = (policy: Policy): Policy => structuredClone(policy);

/** What the server stores: the preset, with Docker open on Tailscale (so it differs from the recommended one). */
const stored = (): Policy => {
	const policy = clone(PRESET);
	policy.levels.docker.tailscale = "full";
	return policy;
};

const levelsOn = (policy: Policy, network: Network) =>
	Object.fromEntries(
		APP_IDS.map((app) => [app, policy.levels[app][network]]),
	) as Record<AppId, Level>;

function serve(
	network: Network,
	options: {
		policy?: Policy;
		totpEnrolled?: boolean;
		lanCidr?: string | null;
		hadCodeCells?: boolean;
	} = {},
) {
	const policy = options.policy ?? stored();
	const totpEnrolled = options.totpEnrolled ?? true;
	api.access.policy.query.mockResolvedValue({
		policy,
		hadCodeCells: options.hadCodeCells ?? false,
		network,
		totpEnrolled,
		lanCidr: options.lanCidr === undefined ? "192.168.1.0/24" : options.lanCidr,
	});
	api.access.mine.query.mockResolvedValue({
		network,
		ip: network === "tailscale" ? "100.101.102.103" : "192.168.1.5",
		levels: levelsOn(policy, network),
		totpEnrolled,
	});
}

function renderPage() {
	const root = createRootRoute();
	const routeTree = root.addChildren([
		createRoute({
			getParentRoute: () => root,
			path: "/settings/access",
			component: AccessPage,
		}),
	]);
	const router = createRouter({
		routeTree,
		history: createMemoryHistory({ initialEntries: ["/settings/access"] }),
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

const cell = (app: AppId, network: Network) =>
	screen.getByLabelText(
		`${APP_LABELS[app]} on ${network === "lan" ? "LAN" : network === "tailscale" ? "Tailscale" : "Internet"}`,
	) as HTMLSelectElement;

/** The policy of the first `access.save` call. */
const sentPolicy = (): Policy =>
	(api.access.save.mutate.mock.calls as [{ policy: Policy }][])[0]?.[0]
		.policy as Policy;

const NET_LABEL = { lan: "LAN", tailscale: "Tailscale", internet: "Internet" };
const signinSwitch = (network: Network) =>
	screen.getByLabelText(`Sign-in on ${NET_LABEL[network]}`) as HTMLInputElement;
const newDevices = (network: Network) =>
	screen.getByLabelText(
		`New browsers on ${network === "lan" ? "Home network" : NET_LABEL[network]}`,
	) as HTMLSelectElement;
const idleMinutes = (network: Network) =>
	screen.getByLabelText(
		`Minutes until an idle session ends on ${NET_LABEL[network]}`,
	) as HTMLInputElement;
const stayOpen = (network: Network) =>
	screen.getByLabelText(
		`Idle sessions stay open on ${NET_LABEL[network]}`,
	) as HTMLInputElement;
const maxHours = (network: Network) =>
	screen.getByLabelText(
		`Hours a session may last on ${NET_LABEL[network]}`,
	) as HTMLInputElement;

const saveButton = () =>
	screen.getByRole("button", { name: "Save" }) as HTMLButtonElement;

beforeEach(() => {
	mockViewport(true);
	api.approvals.note.query
		.mockReset()
		.mockResolvedValue({ show: false, pushDevices: 1 });
	api.approvals.dismissNote.mutate.mockReset().mockResolvedValue({ ok: true });
	api.features.list.query.mockReset().mockResolvedValue(["settings"]);
	api.totp.status.query
		.mockReset()
		.mockResolvedValue({ enabled: true, recoveryCodesRemaining: 10 });
	api.auth.confirm.mutate.mockReset().mockResolvedValue({ csrfToken: "fresh" });
	api.access.save.mutate
		.mockReset()
		.mockImplementation(async ({ policy }: { policy: Policy }) => ({
			policy,
		}));
	serve("lan");
});

describe("Settings > Network access", () => {
	it("says which network you are on and draws the table from the stored policy", async () => {
		serve("tailscale", { policy: stored() });
		renderPage();
		expect(
			await screen.findByText(
				"This browser counts as Tailscale (100.101.102.103)",
			),
		).toBeTruthy();
		// A read-only page on Tailscale (Settings is view there): the cells show the stored levels all the same.
		for (const app of APP_IDS) {
			if (app === "settings") continue;
			for (const network of NETWORKS)
				expect(cell(app, network).value).toBe(stored().levels[app][network]);
		}
		expect(cell("docker", "tailscale").value).toBe("full");
		expect(cell("hostTerminal", "tailscale").value).toBe("full");
	});

	it("says what view leaves to full access, and that Files goes by its own level", async () => {
		serve("tailscale", { policy: stored() });
		renderPage();
		expect(await screen.findByText(/^View only is for looking/)).toBeTruthy();
		expect(
			screen.getByText(
				/^Files goes by its own level\..*folders of stacks, disk images and shares/,
			),
		).toBeTruthy();
	});

	it("offers three levels in words and names the apps as the server does", async () => {
		renderPage();
		await screen.findByText("This browser counts as LAN (192.168.1.5)");
		const options = within(cell("docker", "internet"))
			.getAllByRole("option")
			.map((o) => [(o as HTMLOptionElement).value, o.textContent]);
		expect(options).toEqual([
			["hidden", "Hidden"],
			["view", "View only"],
			["full", "Full"],
		]);
		for (const app of APP_IDS)
			expect(screen.getAllByText(APP_LABELS[app]).length).toBeGreaterThan(0);
	});

	it("shows the LAN cell of Settings locked at Full", async () => {
		renderPage();
		await screen.findByText("This browser counts as LAN (192.168.1.5)");
		expect(screen.queryByLabelText("Settings and system on LAN")).toBeNull();
		expect(screen.getByText("Always full on your LAN")).toBeTruthy();
		// The other two cells of the row are pickers.
		expect(cell("settings", "tailscale")).toBeTruthy();
		expect(cell("settings", "internet")).toBeTruthy();
	});

	it("sends the whole policy when a cell changes and Save is pressed", async () => {
		const user = userEvent.setup();
		renderPage();
		await screen.findByText("This browser counts as LAN (192.168.1.5)");
		expect(saveButton().disabled).toBe(true);

		await user.selectOptions(cell("machines", "internet"), "view");
		expect(saveButton().disabled).toBe(false);
		await user.click(saveButton());

		await waitFor(() =>
			expect(api.access.save.mutate).toHaveBeenCalledTimes(1),
		);
		const expected = stored();
		expected.levels.machines.internet = "view";
		expect(sentPolicy()).toEqual(expected);
		expect(await screen.findByText("Access by network saved")).toBeTruthy();
	});

	it("shows the server's sentence when the save is refused, and keeps the form", async () => {
		const user = userEvent.setup();
		serve("lan");
		api.access.save.mutate.mockRejectedValue(
			trpcError(
				"This would stop you from changing the policy from your LAN.",
				"FORBIDDEN",
			),
		);
		renderPage();
		await screen.findByText("This browser counts as LAN (192.168.1.5)");
		await user.selectOptions(cell("files", "lan"), "view");
		await user.click(saveButton());
		const alert = await screen.findByText(
			"This would stop you from changing the policy from your LAN.",
		);
		expect(alert.closest('[role="alert"]')).toBeTruthy();
		expect(cell("files", "lan").value).toBe("view");
		expect(saveButton().disabled).toBe(false);
	});

	it("fills the recommended preset into the form on its card, and saves only on Save", async () => {
		const user = userEvent.setup();
		renderPage();
		await screen.findByText("This browser counts as LAN (192.168.1.5)");
		expect(cell("docker", "tailscale").value).toBe("full");

		await user.click(screen.getByRole("button", { name: "Home + Tailscale" }));
		expect(cell("docker", "tailscale").value).toBe("view");
		expect(api.access.save.mutate).not.toHaveBeenCalled();
		expect(saveButton().disabled).toBe(false);

		await user.click(saveButton());
		await waitFor(() =>
			expect(api.access.save.mutate).toHaveBeenCalledTimes(1),
		);
		expect(sentPolicy()).toEqual(PRESET);
	});

	it("shows first what another window stored, with the own edits on it, and saves on a second Save", async () => {
		const user = userEvent.setup();
		const was = stored();
		was.signin.internet.allowed = true;
		serve("lan", { policy: was });
		renderPage();
		await screen.findByText("This browser counts as LAN (192.168.1.5)");
		await user.selectOptions(cell("notes", "tailscale"), "view");

		// another window switches the Internet sign-in off meanwhile
		const theirs = clone(was);
		theirs.signin.internet.allowed = false;
		serve("lan", { policy: theirs });
		api.access.save.mutate.mockRejectedValueOnce(
			trpcError(
				"This policy was changed elsewhere meanwhile. Look at the list again, then save.",
				"CONFLICT",
			),
		);
		await user.click(saveButton());

		const elsewhere = await screen.findByRole("list", {
			name: "Changed elsewhere",
		});
		expect(elsewhere.textContent).toBe("May sign in from Internet: on → off");
		// with own edits left the notice stays: it goes with Save or Discard
		expect(screen.queryByRole("button", { name: "Dismiss" })).toBeNull();
		expect(signinSwitch("internet").checked).toBe(false);
		expect(cell("notes", "tailscale").value).toBe("view");
		const list = screen.getByRole("region", { name: "What Save will change" });
		expect(
			within(list)
				.getAllByRole("listitem")
				.map((li) => li.textContent),
		).toEqual(["Notes from Tailscale: Full → View only"]);

		await user.click(saveButton());
		await waitFor(() =>
			expect(api.access.save.mutate).toHaveBeenCalledTimes(2),
		);
		const calls = api.access.save.mutate.mock.calls as unknown as [
			{ policy: Policy; base: Policy },
		][];
		expect(calls[0]?.[0].base).toEqual(was);
		expect(calls[1]?.[0].base).toEqual(theirs);
		expect(calls[1]?.[0].policy.signin.internet.allowed).toBe(false);
		expect(calls[1]?.[0].policy.levels.notes.tailscale).toBe("view");
		expect(await screen.findByText("Access by network saved")).toBeTruthy();
		expect(
			screen.queryByRole("list", { name: "Changed elsewhere" }),
		).toBeNull();
	});

	it("says only that it was changed elsewhere where no own edit is left, until dismissed", async () => {
		const user = userEvent.setup();
		renderPage();
		await screen.findByText("This browser counts as LAN (192.168.1.5)");
		await user.selectOptions(cell("notes", "tailscale"), "view");

		// another window made the very same change
		const theirs = stored();
		theirs.levels.notes.tailscale = "view";
		serve("lan", { policy: theirs });
		api.access.save.mutate.mockRejectedValueOnce(
			trpcError(
				"This policy was changed elsewhere meanwhile. Look at the list again, then save.",
				"CONFLICT",
			),
		);
		await user.click(saveButton());

		expect(
			await screen.findByText("This policy was changed elsewhere"),
		).toBeTruthy();
		expect(screen.queryByText(/Your own edits are on top of it/)).toBeNull();
		// one notice says it, and none offers to write over what changed
		expect(
			screen.queryByRole("button", { name: "Load the new values" }),
		).toBeNull();
		// nothing is left to save, so nothing says to save
		expect(screen.queryByText("Not saved")).toBeNull();
		await user.click(screen.getByRole("button", { name: "Dismiss" }));
		expect(screen.queryByText("This policy was changed elsewhere")).toBeNull();
	});

	it("asks for the password again when the server asks for a confirmation, then saves", async () => {
		const user = userEvent.setup();
		api.access.save.mutate.mockRejectedValueOnce(confirmRequiredError());
		api.totp.status.query.mockResolvedValue({
			enabled: false,
			recoveryCodesRemaining: 0,
		});
		renderPage();
		await screen.findByText("This browser counts as LAN (192.168.1.5)");
		await user.selectOptions(cell("notes", "internet"), "view");
		await user.click(saveButton());

		await user.type(await screen.findByLabelText("Password"), "pw");
		await user.click(screen.getByRole("button", { name: "Confirm" }));

		await waitFor(() =>
			expect(api.access.save.mutate).toHaveBeenCalledTimes(2),
		);
		expect(api.auth.confirm.mutate).toHaveBeenCalled();
		expect(await screen.findByText("Access by network saved")).toBeTruthy();
	});

	it("the password confirm lists what it confirms and has the password field in focus", async () => {
		const user = userEvent.setup();
		api.access.save.mutate.mockRejectedValueOnce(confirmRequiredError());
		api.totp.status.query.mockResolvedValue({
			enabled: false,
			recoveryCodesRemaining: 0,
		});
		renderPage();
		await screen.findByText("This browser counts as LAN (192.168.1.5)");
		await user.selectOptions(cell("notes", "internet"), "view");
		await user.selectOptions(cell("machines", "internet"), "view");
		await user.click(saveButton());

		const dialog = await screen.findByRole("dialog", {
			name: "Confirm it's you",
		});
		const list = within(dialog).getByRole("list", {
			name: "Changes to confirm",
		});
		const lines = within(list)
			.getAllByRole("listitem")
			.map((li) => li.textContent);
		expect(lines).toEqual([
			expect.stringMatching(/^Virtual machines from Internet: .* → View only$/),
			expect.stringMatching(/^Notes from Internet: .* → View only$/),
		]);
		await waitFor(() =>
			expect(document.activeElement).toBe(
				within(dialog).getByLabelText("Password"),
			),
		);
	});

	it("has one save for the whole page, in a footer that counts the unsaved changes, with Discard", async () => {
		const user = userEvent.setup();
		renderPage();
		await screen.findByText("This browser counts as LAN (192.168.1.5)");
		expect(screen.getAllByRole("button", { name: "Save" })).toHaveLength(1);
		// The page is headed once: no second "Access by network" or "Network access" heading inside it.
		expect(
			screen.queryByRole("heading", { name: "Network access" }),
		).toBeNull();
		expect(screen.queryByText("Always on on your LAN")).toBeNull();
		await user.click(signinSwitch("internet"));
		await user.selectOptions(cell("notes", "internet"), "view");
		expect(screen.getByText("2 unsaved changes")).toBeTruthy();
		await user.click(screen.getByRole("button", { name: "Discard" }));
		expect(screen.queryByText(/unsaved change/)).toBeNull();
		expect(saveButton().disabled).toBe(true);
	});

	it("warns before the save when sign-in is on for a network that takes no new devices", async () => {
		const user = userEvent.setup();
		renderPage();
		await screen.findByText("This browser counts as LAN (192.168.1.5)");
		// Internet starts with sign-in off and new devices "Not allowed".
		expect(screen.queryByText("Check this combination")).toBeNull();
		await user.click(signinSwitch("internet"));
		expect(await screen.findByText("Check this combination")).toBeTruthy();
		expect(screen.getByText(/new devices are not allowed there/)).toBeTruthy();
	});

	it("edits the extra LAN ranges: add, remove, a hint for what is no network, trimmed on save", async () => {
		const user = userEvent.setup();
		renderPage();
		await screen.findByText("This browser counts as LAN (192.168.1.5)");
		expect(screen.getByText(/192\.168\.1\.0\/24/)).toBeTruthy();

		await user.click(screen.getByRole("button", { name: "Add range" }));
		const first = screen.getByLabelText("Extra LAN range 1");
		await user.type(first, "10.9.0.0/16 ");
		expect(screen.queryByText(/not a network like/)).toBeNull();

		await user.click(screen.getByRole("button", { name: "Add range" }));
		const second = screen.getByLabelText("Extra LAN range 2");
		await user.type(second, "banana");
		expect(await screen.findByText(/not a network like/)).toBeTruthy();

		await user.click(screen.getByRole("button", { name: "Remove range 2" }));
		expect(screen.queryByLabelText("Extra LAN range 2")).toBeNull();
		expect(screen.queryByText(/not a network like/)).toBeNull();

		await user.click(saveButton());
		await waitFor(() =>
			expect(api.access.save.mutate).toHaveBeenCalledTimes(1),
		);
		expect(sentPolicy().extraLan).toEqual(["10.9.0.0/16"]);
	});

	it("is read only when Settings is view only from this network: the cells are disabled and there is no Save", async () => {
		serve("tailscale");
		renderPage();
		await screen.findByText(
			"This browser counts as Tailscale (100.101.102.103)",
		);
		for (const select of screen.getAllByRole("combobox"))
			expect((select as HTMLSelectElement).disabled).toBe(true);
		expect(screen.queryByRole("button", { name: "Save" })).toBeNull();
		for (const name of ["Home only", "Home + Tailscale"])
			expect(
				(screen.getByRole("button", { name }) as HTMLButtonElement).disabled,
			).toBe(true);
		expect(screen.queryByRole("button", { name: "Add range" })).toBeNull();
	});

	it("says so when the policy cannot be loaded", async () => {
		api.access.policy.query.mockRejectedValue(new Error("Database is busy"));
		renderPage();
		expect(await screen.findByText("Database is busy")).toBeTruthy();
	});

	it("is axe clean", async () => {
		const { container } = renderPage();
		await screen.findByText("This browser counts as LAN (192.168.1.5)");
		expect((await axe(container)).violations).toEqual([]);
	});

	it("is axe clean with the Sign-in block", async () => {
		serve("lan", { hadCodeCells: true });
		const { container } = renderPage();
		await screen.findByText("This browser counts as LAN (192.168.1.5)");
		expect(await screen.findByText(CODE_LEVEL_GONE)).toBeTruthy();
		expect((await axe(container)).violations).toEqual([]);
	});
});

describe("Settings > Network access > presets", () => {
	const preset = (name: string) =>
		screen.getByRole("button", { name }) as HTMLButtonElement;
	const card = (name: string) =>
		preset(name).closest(".acc-preset") as HTMLElement;
	const ready = () =>
		screen.findByText("This browser counts as LAN (192.168.1.5)");
	const passkey = (works: boolean) =>
		api.passkeys.list.query.mockResolvedValue({
			rpId: "example.com",
			passkeys: [{ id: "a", works }],
			account: { passwordless: false },
		});
	const sentences = () =>
		[...document.querySelectorAll(".acc-sent > div")].map(
			(line) => line.textContent,
		);
	const changes = () =>
		screen
			.queryByRole("region", { name: "What Save will change" })
			?.querySelectorAll("li");

	beforeEach(() => {
		serve("lan", { policy: clone(PRESET) });
		passkey(true);
	});

	it("offers two starting points, side by side", async () => {
		renderPage();
		await ready();
		const presets = screen.getByRole("region", { name: "Presets" });
		expect(
			within(presets)
				.getAllByRole("button")
				.map((button) => button.textContent),
		).toEqual(["Home only", "Home + Tailscale"]);
	});

	it("marks the preset the policy is, and says when it is the owner's own", async () => {
		const user = userEvent.setup();
		renderPage();
		await ready();
		expect(preset("Home + Tailscale").getAttribute("aria-pressed")).toBe(
			"true",
		);
		expect(preset("Home only").getAttribute("aria-pressed")).toBe("false");
		expect(screen.queryByText("Custom")).toBeNull();
		await user.selectOptions(cell("files", "internet"), "view");
		expect(screen.getByText("Custom")).toBeTruthy();
		for (const name of ["Home only", "Home + Tailscale"])
			expect(preset(name).getAttribute("aria-pressed")).toBe("false");
	});

	it("shows what each card means for each network before it is picked", async () => {
		renderPage();
		await ready();
		expect(card("Home only").textContent).toContain(
			"Sign-in is off and every app is hidden.",
		);
		expect(card("Home + Tailscale").textContent).toContain(
			"11 apps in full, 4 view only. Settings can only be viewed.",
		);
	});

	it("lists exactly what Save will change before it is saved, and saves through the confirmation", async () => {
		const user = userEvent.setup();
		api.access.save.mutate.mockRejectedValueOnce(confirmRequiredError());
		renderPage();
		await ready();
		expect(changes()).toBeUndefined();
		await user.click(preset("Home only"));
		const listed = [...(changes() ?? [])].map((li) => li.textContent);
		expect(listed).toContain("May sign in from Tailscale: on → off");
		expect(listed).toContain("Docker from Tailscale: View only → Hidden");
		expect(listed).toContain("Files from Internet: Full → Hidden");
		expect(listed.some((line) => line?.includes("LAN"))).toBe(false);
		expect(api.access.save.mutate).not.toHaveBeenCalled();
		await user.click(saveButton());
		const dialog = within(await screen.findByRole("dialog"));
		expect(
			dialog.getByText("May sign in from Tailscale: on → off"),
		).toBeTruthy();
	});

	it("leaves the extra ranges alone and says that they count as the home network", async () => {
		const user = userEvent.setup();
		const policy = clone(PRESET);
		policy.extraLan = ["10.9.0.0/16", "10.8.0.0/16"];
		serve("lan", { policy });
		renderPage();
		await ready();
		expect(
			screen.getByText(/2 extra ranges also count as your home network\./),
		).toBeTruthy();
		await user.click(preset("Home only"));
		await user.click(saveButton());
		await waitFor(() => expect(api.access.save.mutate).toHaveBeenCalled());
		expect(sentPolicy().extraLan).toEqual(policy.extraLan);
		expect(sentPolicy().signin.lan).toEqual(policy.signin.lan);
		expect(sentPolicy().levels.files.tailscale).toBe("hidden");
	});

	it("keeps a card off, with the server's sentence, that would take the policy away from here", async () => {
		const open = clone(PRESET);
		open.levels.settings.tailscale = "full";
		serve("tailscale", { policy: open });
		renderPage();
		await screen.findByText(
			"This browser counts as Tailscale (100.101.102.103)",
		);
		for (const name of ["Home only", "Home + Tailscale"]) {
			expect(preset(name).disabled).toBe(true);
			expect(card(name).textContent).toContain(
				"This would stop you from changing the policy from Tailscale.",
			);
		}
	});

	it("shows at a glance a sentence for each network and a mark for each app", async () => {
		const user = userEvent.setup();
		renderPage();
		await ready();
		expect(sentences()).toEqual([
			`LANAll ${APP_IDS.length} apps in full.`,
			"Tailscale11 apps in full, 4 view only. Settings can only be viewed.",
			"InternetSign-in is off for browsers; API tokens still follow the app levels.",
		]);
		expect(
			screen.getByText(
				/Browsers get in once sign-in is on for a network; API tokens follow the levels either way\./,
			),
		).toBeTruthy();
		expect(
			screen.getByText(
				"Public links and published apps are not changed by this.",
			),
		).toBeTruthy();
		const glance = () =>
			within(screen.getByRole("table", { name: "At a glance" }));
		const marks = (app: string) =>
			[
				...(glance().getByRole("rowheader", { name: app }).parentElement
					?.children ?? []),
			]
				.slice(1)
				.map((c) => c.querySelector(".sr-only")?.textContent);
		expect(glance().getAllByRole("row")).toHaveLength(APP_IDS.length + 1);
		// sign-in off wins over the levels
		expect(marks("Files")).toEqual(["Full", "Full", "Sign-in is off"]);
		expect(marks("Docker")).toEqual(["Full", "View only", "Sign-in is off"]);
		// it follows the form, not only what is saved
		await user.click(preset("Home only"));
		expect(marks("Docker")).toEqual([
			"Full",
			"Sign-in is off",
			"Sign-in is off",
		]);
		await user.click(
			screen.getByRole("switch", { name: "Sign-in on Internet" }),
		);
		expect(marks("Docker")).toEqual(["Full", "Sign-in is off", "Hidden"]);
	});

	it("is axe clean with a preset picked", async () => {
		const user = userEvent.setup();
		const { container } = renderPage();
		await ready();
		await user.click(preset("Home only"));
		expect((await axe(container)).violations).toEqual([]);
	});
});

describe("Settings > Network access > Sign-in", () => {
	beforeEach(() => {
		localStorage.clear();
		mockViewport(true);
		api.features.list.query.mockReset().mockResolvedValue(["settings"]);
		api.totp.status.query
			.mockReset()
			.mockResolvedValue({ enabled: false, recoveryCodesRemaining: 0 });
		api.auth.confirm.mutate
			.mockReset()
			.mockResolvedValue({ csrfToken: "fresh" });
		api.access.save.mutate
			.mockReset()
			.mockImplementation(async ({ policy }: { policy: Policy }) => ({
				policy,
			}));
		passkeyList({});
		serve("lan");
	});

	const passkeyList = (over: { working?: boolean; passwordless?: boolean }) =>
		api.passkeys.list.query.mockReset().mockResolvedValue({
			passkeys:
				over.working === false
					? []
					: [{ id: "p1", name: "MacBook", works: true, rpId: "example.test" }],
			rpId: "example.test",
			suggestedName: "Mac",
			account: {
				passwordless: over.passwordless ?? false,
				codeWithPasskey: false,
			},
			codeOffAt: null,
		});
	const signWith = (network: Network) =>
		screen.getByLabelText(
			`Sign in with on ${NET_LABEL[network]}`,
		) as HTMLSelectElement;

	it("has a 'Sign in with' row: the LAN locked with its hint, the others choose", async () => {
		renderPage();
		await screen.findByText("This browser counts as LAN (192.168.1.5)");
		expect(screen.queryByLabelText("Sign in with on LAN")).toBeNull();
		expect(screen.getByText(LAN_KEEPS_PASSWORD)).toBeTruthy();
		expect(signWith("tailscale").value).toBe("either");
		expect(
			within(signWith("internet"))
				.getAllByRole("option")
				.map((o) => o.textContent),
		).toEqual(["Passkey or password + code", "Passkey only"]);
	});

	it("suggests Passkey only for the Internet while it is off", async () => {
		const user = userEvent.setup();
		renderPage();
		await screen.findByText("This browser counts as LAN (192.168.1.5)");
		expect(screen.getByText(PASSKEY_ONLY_SUGGESTED)).toBeTruthy();
		await user.selectOptions(signWith("internet"), "passkey");
		expect(screen.queryByText(PASSKEY_ONLY_SUGGESTED)).toBeNull();
	});

	it("Passkey only is disabled, with its reason, without a passkey that works", async () => {
		passkeyList({ working: false });
		renderPage();
		await screen.findByText("This browser counts as LAN (192.168.1.5)");
		const only = within(signWith("internet")).getByRole("option", {
			name: "Passkey only",
		}) as HTMLOptionElement;
		expect(only.disabled).toBe(true);
		expect(
			screen.getAllByText(PASSKEY_ONLY_NEEDS_PASSKEY).length,
		).toBeGreaterThan(0);
	});

	it("says a stored Passkey only is not in force when no passkey works", async () => {
		passkeyList({ working: false });
		const policy = stored();
		policy.signin.internet.passkeyOnly = true;
		serve("lan", { policy });
		renderPage();
		await screen.findByText("This browser counts as LAN (192.168.1.5)");
		expect(
			screen.getByText(PASSKEY_ONLY_INACTIVE("example.test")),
		).toBeTruthy();
	});

	it("says passwordless overrides the row while it is in force", async () => {
		passkeyList({ passwordless: true });
		renderPage();
		await screen.findByText("This browser counts as LAN (192.168.1.5)");
		expect(await screen.findByText(PASSWORDLESS_OVERRIDES)).toBeTruthy();
		// The cells stay editable for the day it is turned off.
		expect(signWith("internet").disabled).toBe(false);
	});

	it("a save sends passkeyOnly", async () => {
		const user = userEvent.setup();
		renderPage();
		await screen.findByText("This browser counts as LAN (192.168.1.5)");
		await user.selectOptions(signWith("internet"), "passkey");
		await user.click(saveButton());
		await waitFor(() =>
			expect(api.access.save.mutate).toHaveBeenCalledTimes(1),
		);
		expect(sentPolicy().signin.internet.passkeyOnly).toBe(true);
		expect(sentPolicy().signin.tailscale.passkeyOnly).toBe(false);
		expect(sentPolicy().signin.lan.passkeyOnly).toBe(false);
	});

	it("shows one column per network with the stored rules, above the table of apps", async () => {
		renderPage();
		await screen.findByText("This browser counts as LAN (192.168.1.5)");
		expect(signinSwitch("tailscale").checked).toBe(true);
		expect(signinSwitch("internet").checked).toBe(false);
		expect(newDevices("lan").value).toBe("device-button");
		expect(newDevices("tailscale").value).toBe("cli");
		expect(newDevices("internet").value).toBe("none");
		// Stays open is said in words, not as a disabled field.
		expect(
			screen.queryByLabelText("Minutes until an idle session ends on LAN"),
		).toBeNull();
		expect(stayOpen("lan").checked).toBe(true);
		expect(idleMinutes("tailscale").value).toBe("10");
		expect(stayOpen("tailscale").checked).toBe(false);
		expect(maxHours("lan").value).toBe("168");
		expect(maxHours("tailscale").value).toBe("12");
		// above the apps
		const heading = screen.getByRole("heading", { name: "Sign-in" });
		const table = cell("docker", "lan");
		expect(
			heading.compareDocumentPosition(table) & Node.DOCUMENT_POSITION_FOLLOWING,
		).toBeTruthy();
	});

	it("locks the LAN: sign-in is always on there and new devices cannot be turned away", async () => {
		renderPage();
		await screen.findByText("This browser counts as LAN (192.168.1.5)");
		expect(screen.queryByLabelText("Sign-in on LAN")).toBeNull();
		expect(screen.getByText("The LAN cannot be switched off")).toBeTruthy();
		const none = within(newDevices("lan")).getByRole("option", {
			name: "Not allowed",
		}) as HTMLOptionElement;
		expect(none.disabled).toBe(true);
		const tailscaleNone = within(newDevices("tailscale")).getByRole("option", {
			name: "Not allowed",
		}) as HTMLOptionElement;
		expect(tailscaleNone.disabled).toBe(false);
		expect(
			within(newDevices("tailscale"))
				.getAllByRole("option")
				.map((o) => o.textContent),
		).toEqual([
			"Devices, button or command",
			"Button or command",
			"Devices or command",
			"Command only",
			"Not allowed",
		]);
		expect(screen.getByText("Also from your devices.")).toBeTruthy();
		expect(screen.getByText("Only the command on the server.")).toBeTruthy();
	});

	it("shows the note of the update once, and takes it away on Got it", async () => {
		const user = userEvent.setup();
		api.approvals.note.query
			.mockResolvedValueOnce({ show: true, pushDevices: 1 })
			.mockResolvedValue({ show: false, pushDevices: 1 });
		renderPage();
		expect(
			await screen.findByText("New: approve a browser from your devices"),
		).toBeTruthy();
		expect(screen.queryByText("No device gets push messages")).toBeNull();
		await user.click(screen.getByRole("button", { name: "Got it" }));
		expect(api.approvals.dismissNote.mutate).toHaveBeenCalled();
		await waitFor(() =>
			expect(
				screen.queryByText("New: approve a browser from your devices"),
			).toBeNull(),
		);
	});

	it("gives each network of New browsers a line with its full name", async () => {
		renderPage();
		await screen.findByText("New browsers");
		const row = newDevices("lan").closest(".acc-row") as HTMLElement;
		// room for the longest choice: a line each, not a narrow column each
		expect(row.classList.contains("is-wide")).toBe(true);
		expect(within(row).getByText("Home network")).toBeTruthy();
		expect(within(row).queryByText("LAN")).toBeNull();
	});

	it("warns when devices are offered and none gets push messages", async () => {
		const user = userEvent.setup();
		api.approvals.note.query.mockResolvedValue({
			show: false,
			pushDevices: 0,
		});
		renderPage();
		expect(
			await screen.findByText("No device gets push messages"),
		).toBeTruthy();
		// no network offers devices: nothing to warn about
		await user.selectOptions(newDevices("lan"), "cli");
		expect(screen.queryByText("No device gets push messages")).toBeNull();
	});

	it("sends the changed rules with Save", async () => {
		const user = userEvent.setup();
		renderPage();
		await screen.findByText("This browser counts as LAN (192.168.1.5)");

		await user.click(signinSwitch("internet"));
		await user.selectOptions(newDevices("internet"), "cli");
		await user.clear(idleMinutes("tailscale"));
		await user.type(idleMinutes("tailscale"), "30");
		await user.clear(maxHours("tailscale"));
		await user.type(maxHours("tailscale"), "48");
		await user.click(stayOpen("internet"));
		expect(
			screen.queryByLabelText("Minutes until an idle session ends on Internet"),
		).toBeNull();
		await user.click(saveButton());

		await waitFor(() =>
			expect(api.access.save.mutate).toHaveBeenCalledTimes(1),
		);
		const sent = sentPolicy().signin;
		expect(sent.internet).toEqual({
			allowed: true,
			newDevices: "cli",
			idleMinutes: null,
			maxHours: 12,
			passkeyOnly: false,
		});
		expect(sent.tailscale).toEqual({
			allowed: true,
			newDevices: "cli",
			idleMinutes: 30,
			maxHours: 48,
			passkeyOnly: false,
		});
		expect(sent.lan).toEqual(PRESET.signin.lan);
		expect(await screen.findByText("Access by network saved")).toBeTruthy();
	});

	it("gives a minute count back to a network that stops staying open", async () => {
		const user = userEvent.setup();
		renderPage();
		await screen.findByText("This browser counts as LAN (192.168.1.5)");
		await user.click(stayOpen("lan"));
		expect(idleMinutes("lan").value).toBe("10");
		await user.click(saveButton());
		await waitFor(() =>
			expect(api.access.save.mutate).toHaveBeenCalledTimes(1),
		);
		expect(sentPolicy().signin.lan.idleMinutes).toBe(10);
	});

	it("says what is out of range and keeps Save off until it is fixed", async () => {
		const user = userEvent.setup();
		renderPage();
		await screen.findByText("This browser counts as LAN (192.168.1.5)");
		await user.clear(idleMinutes("tailscale"));
		await user.type(idleMinutes("tailscale"), "4");
		expect(await screen.findByText("5 to 1440 minutes.")).toBeTruthy();
		expect(saveButton().getAttribute("aria-disabled")).toBe("true");
		await user.clear(idleMinutes("tailscale"));
		await user.type(idleMinutes("tailscale"), "5");
		expect(screen.queryByText("5 to 1440 minutes.")).toBeNull();
		await user.clear(maxHours("lan"));
		expect(await screen.findByText("1 to 720 hours.")).toBeTruthy();
		await user.type(maxHours("lan"), "721");
		expect(screen.getByText("1 to 720 hours.")).toBeTruthy();
		expect(saveButton().getAttribute("aria-disabled")).toBe("true");
		await user.clear(maxHours("lan"));
		await user.type(maxHours("lan"), "720");
		expect(saveButton().disabled).toBe(false);
	});

	it("shows the server's sentence when the save would stop you from signing in", async () => {
		const user = userEvent.setup();
		serve("tailscale", {
			policy: (() => {
				const p = stored();
				p.levels.settings.tailscale = "full";
				return p;
			})(),
		});
		api.access.save.mutate.mockRejectedValue(
			trpcError(
				"This would stop you from signing in from Tailscale.",
				"FORBIDDEN",
			),
		);
		renderPage();
		await screen.findByText(
			"This browser counts as Tailscale (100.101.102.103)",
		);
		await user.click(signinSwitch("tailscale"));
		await user.click(saveButton());
		const alert = await screen.findByText(
			"This would stop you from signing in from Tailscale.",
		);
		expect(alert.closest('[role="alert"]')).toBeTruthy();
		expect(signinSwitch("tailscale").checked).toBe(false);
	});

	it("saves through the confirm dialog: the call is refused once, the dialog asks, the save goes through", async () => {
		const user = userEvent.setup();
		api.access.save.mutate.mockRejectedValueOnce(confirmRequiredError());
		renderPage();
		await screen.findByText("This browser counts as LAN (192.168.1.5)");
		await user.click(signinSwitch("internet"));
		await user.click(saveButton());
		await user.type(await screen.findByLabelText("Password"), "pw");
		await user.click(screen.getByRole("button", { name: "Confirm" }));
		await waitFor(() =>
			expect(api.access.save.mutate).toHaveBeenCalledTimes(2),
		);
		expect(api.auth.confirm.mutate).toHaveBeenCalledWith({ password: "pw" });
		expect(sentPolicy().signin.internet.allowed).toBe(true);
	});

	it("the recommended card puts the recommended rules back, and leaves the home network's rule alone", async () => {
		const user = userEvent.setup();
		const odd = stored();
		odd.signin.tailscale.idleMinutes = 99;
		odd.signin.lan.maxHours = 3;
		serve("lan", { policy: odd });
		renderPage();
		await screen.findByText("This browser counts as LAN (192.168.1.5)");
		expect(idleMinutes("tailscale").value).toBe("99");
		await user.click(screen.getByRole("button", { name: "Home + Tailscale" }));
		expect(idleMinutes("tailscale").value).toBe("10");
		expect(maxHours("lan").value).toBe("3");
	});

	it("is read only with the rest of the page when Settings is view only from this network", async () => {
		serve("tailscale");
		renderPage();
		await screen.findByText(
			"This browser counts as Tailscale (100.101.102.103)",
		);
		expect(signinSwitch("internet").disabled).toBe(true);
		expect(newDevices("tailscale").disabled).toBe(true);
		expect(idleMinutes("tailscale").disabled).toBe(true);
		expect(stayOpen("lan").disabled).toBe(true);
		expect(maxHours("tailscale").disabled).toBe(true);
	});

	it("says once that the 2FA code level is gone when the stored policy had it, and not again after Got it", async () => {
		const user = userEvent.setup();
		serve("lan", { hadCodeCells: true });
		const first = renderPage();
		expect(await screen.findByText(CODE_LEVEL_GONE)).toBeTruthy();
		await user.click(screen.getByRole("button", { name: "Got it" }));
		expect(screen.queryByText(CODE_LEVEL_GONE)).toBeNull();
		first.unmount();
		renderPage();
		await screen.findByText("This browser counts as LAN (192.168.1.5)");
		expect(screen.queryByText(CODE_LEVEL_GONE)).toBeNull();
	});

	it("says nothing about the code level when the stored policy never had it", async () => {
		renderPage();
		await screen.findByText("This browser counts as LAN (192.168.1.5)");
		expect(screen.queryByText(CODE_LEVEL_GONE)).toBeNull();
	});
});
