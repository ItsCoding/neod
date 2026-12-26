import type { ClaudePluginStatus, TerminalTarget } from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";
import { ToastProvider } from "@/components/ui/toast";
import { AccessProvider } from "@/features/access/useAccess";
import { ConfirmProvider } from "@/features/auth/ConfirmDialog";
import { ClaudePluginCard } from "./ClaudePluginCard";

const api = vi.hoisted(() => ({
	access: { mine: { query: vi.fn() } },
	features: { list: { query: vi.fn() } },
	claudeBridge: {
		commands: { get: { query: vi.fn() }, set: { mutate: vi.fn() } },
	},
	terminal: {
		targets: { list: { query: vi.fn() } },
		claude: {
			plugin: {
				status: { query: vi.fn() },
				install: { mutate: vi.fn() },
				remove: { mutate: vi.fn() },
				reload: { mutate: vi.fn() },
			},
		},
	},
}));
vi.mock("@/lib/trpc", () => ({ trpcClient: api }));

const plugin = api.terminal.claude.plugin;

/** `access`: what `access.mine` says; without it the card is mounted outside a provider, where nothing is restricted. */
function mount(access?: object) {
	const queryClient = new QueryClient({
		defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
	});
	if (access) api.access.mine.query.mockResolvedValue(access);
	const card = <ClaudePluginCard />;
	return render(
		<QueryClientProvider client={queryClient}>
			<ToastProvider>
				<ConfirmProvider>
					{access ? <AccessProvider>{card}</AccessProvider> : card}
				</ConfirmProvider>
			</ToastProvider>
		</QueryClientProvider>,
	);
}

const targets: TerminalTarget[] = [
	{ id: "host", label: "This host", kind: "host" },
	{ id: "dev-box", label: "dev-box", kind: "vm", state: "available" },
	{ id: "c1", label: "web-1", kind: "container" },
];

const status = (
	over: Partial<ClaudePluginStatus> = {},
): ClaudePluginStatus => ({
	target: "host",
	state: "installed",
	installedVersion: "1.0.0",
	bundleVersion: "1.0.0",
	running: 0,
	notLoaded: 0,
	jq: true,
	perl: true,
	events: "off",
	...over,
});

beforeEach(() => {
	api.claudeBridge.commands.get.query.mockResolvedValue({
		commands: ["forecast"],
		safe: ["usage", "cost", "context", "model", "compact", "clear"],
		blocked: [
			"exit",
			"quit",
			"logout",
			"login",
			"config",
			"plugin",
			"reload-plugins",
		],
	});
	api.features.list.query.mockResolvedValue(["terminal"]);
	api.terminal.targets.list.query.mockResolvedValue(targets);
	plugin.status.query.mockImplementation(
		async ({ target }: { target: string }) =>
			status({ target, state: "not-installed", installedVersion: undefined }),
	);
});
afterEach(() => {
	cleanup();
	vi.clearAllMocks();
});

const button = (name: RegExp | string) =>
	screen.queryByRole("button", { name }) as HTMLButtonElement | null;

describe("ClaudePluginCard", () => {
	const HTTPS = "Open neod over HTTPS to see this.";
	const LAN = "Open neod from your LAN to see this.";

	it.each([
		["plain HTTP", { shellTransport: false }, [HTTPS, HTTPS], []],
		[
			"a network that only looks at the host terminal",
			{ levels: { hostTerminal: "view", shells: "full" } },
			[LAN],
			["dev-box"],
		],
		[
			"a network where the other shells are hidden",
			{ levels: { hostTerminal: "full", shells: "hidden" } },
			[LAN],
			["host"],
		],
	])("no refused question: %s", async (_, access, lines, asked) => {
		mount({ network: "lan", levels: {}, shellTransport: true, ...access });
		expect(await screen.findByText("dev-box")).toBeTruthy();
		await waitFor(() => {
			for (const line of new Set(lines))
				expect(screen.getAllByText(line)).toHaveLength(
					lines.filter((l) => l === line).length,
				);
			expect(plugin.status.query.mock.calls.map((c) => c[0].target)).toEqual(
				asked,
			);
		});
		// nothing to press where nothing is known
		expect(screen.queryAllByRole("button", { name: "Install" })).toHaveLength(
			asked.length,
		);
		expect(screen.queryByText("Checking…")).toBeNull();
	});

	it("lists the host and the VMs, never a container", async () => {
		mount();
		expect(await screen.findByText("This host")).toBeTruthy();
		expect(screen.getByText("dev-box")).toBeTruthy();
		expect(screen.queryByText("web-1")).toBeNull();
		expect(screen.getByText("Claude Code view")).toBeTruthy();
		await waitFor(() => expect(plugin.status.query).toHaveBeenCalledTimes(2));
		expect(plugin.status.query).toHaveBeenCalledWith({ target: "host" });
		expect(plugin.status.query).toHaveBeenCalledWith({ target: "dev-box" });
	});

	it.each([
		[
			"installed",
			{ state: "installed" as const },
			"Installed (1.0.0)",
			["Remove", "Load into running sessions"],
			["Install", "Update"],
		],
		[
			"installed with sessions to load",
			{ state: "installed" as const, running: 2, notLoaded: 2 },
			"Installed (1.0.0)",
			["Remove", "Load into 2 running sessions"],
			["Install", "Update"],
		],
		[
			"one session to load",
			{ state: "installed" as const, running: 1, notLoaded: 1 },
			"Installed (1.0.0)",
			["Remove", "Load into 1 running session"],
			["Install"],
		],
		[
			"outdated",
			{ state: "outdated" as const, installedVersion: "0.9.0" },
			"Outdated (0.9.0, neod has 1.0.0)",
			["Update", "Remove"],
			["Install", "Load"],
		],
		[
			"modified",
			{ state: "modified" as const },
			"Modified on the machine",
			["Update", "Remove"],
			["Install", "Load"],
		],
		[
			"disabled",
			{ state: "disabled" as const },
			"Turned off in Claude Code",
			["Update", "Remove"],
			["Install", "Load"],
		],
		[
			"not installed",
			{ state: "not-installed" as const, installedVersion: undefined },
			"Not installed",
			["Install"],
			["Update", "Remove", "Load"],
		],
		[
			"no cli",
			{ state: "no-cli" as const, installedVersion: undefined },
			"Claude Code not found",
			[],
			["Install", "Update", "Remove", "Load"],
		],
		[
			"unreachable",
			{ state: "unreachable" as const, installedVersion: undefined },
			"Not reachable",
			[],
			["Install", "Update", "Remove", "Load"],
		],
	])(
		"shows each state's chip and buttons: %s",
		async (_name, over, chip, present, absent) => {
			api.terminal.targets.list.query.mockResolvedValue([targets[0]]);
			plugin.status.query.mockResolvedValue(status(over));
			const { container } = mount();
			expect(await screen.findByText(chip)).toBeTruthy();
			for (const name of present)
				expect(button(new RegExp(`^${name}`)), name).toBeTruthy();
			for (const name of absent)
				expect(button(new RegExp(`^${name}`)), name).toBeNull();
			expect((await axe(container)).violations).toEqual([]);
		},
	);

	it("shows the owner's command list under the machines", async () => {
		mount();
		expect(await screen.findByText("Commands the chat may run")).toBeTruthy();
		expect(await screen.findByText("/forecast")).toBeTruthy();
	});

	it("says a stopped machine is stopped and asks nothing of it", async () => {
		api.terminal.targets.list.query.mockResolvedValue([
			targets[0],
			{ id: "dev-box", label: "dev-box", kind: "vm", state: "stopped" },
		]);
		plugin.status.query.mockResolvedValue(status());
		mount();
		expect(await screen.findByText("Machine is stopped")).toBeTruthy();
		await screen.findByText("Installed (1.0.0)");
		expect(plugin.status.query).toHaveBeenCalledTimes(1);
		expect(plugin.status.query).toHaveBeenCalledWith({ target: "host" });
	});

	it("says how the live events arrive under an installed row", async () => {
		api.terminal.targets.list.query.mockResolvedValue([targets[0]]);
		plugin.status.query.mockResolvedValue(status({ events: "socket" }));
		const first = mount();
		expect(await screen.findByText("Live events: by socket")).toBeTruthy();
		first.unmount();
		plugin.status.query.mockResolvedValue(status({ events: "spool" }));
		mount();
		expect(
			await screen.findByText("Live events: by file (slower)"),
		).toBeTruthy();
	});

	it("shows no events line while no chat view is open", async () => {
		api.terminal.targets.list.query.mockResolvedValue([targets[0]]);
		plugin.status.query.mockResolvedValue(status({ events: "off" }));
		mount();
		await screen.findByText("Installed (1.0.0)");
		expect(screen.queryByText(/Live events/)).toBeNull();
	});

	it("install refreshes the row without asking for a confirm", async () => {
		api.terminal.targets.list.query.mockResolvedValue([targets[0]]);
		plugin.install.mutate.mockResolvedValue(status());
		mount();
		await screen.findByText("Not installed");
		await userEvent.setup().click(button("Install") as HTMLButtonElement);
		await waitFor(() =>
			expect(plugin.install.mutate).toHaveBeenCalledWith({ target: "host" }),
		);
		expect(await screen.findByText("Installed (1.0.0)")).toBeTruthy();
		expect(button("Install")).toBeNull();
	});

	it("remove and update call their procedures", async () => {
		api.terminal.targets.list.query.mockResolvedValue([targets[0]]);
		plugin.status.query.mockResolvedValue(status({ state: "modified" }));
		plugin.install.mutate.mockResolvedValue(status());
		plugin.remove.mutate.mockResolvedValue(
			status({ state: "not-installed", installedVersion: undefined }),
		);
		mount();
		await screen.findByText("Modified on the machine");
		const user = userEvent.setup();
		await user.click(button("Update") as HTMLButtonElement);
		await screen.findByText("Installed (1.0.0)");
		expect(plugin.install.mutate).toHaveBeenCalledWith({ target: "host" });
		await user.click(button("Remove") as HTMLButtonElement);
		// a plain question, no password: the button of the dialog removes
		expect(plugin.remove.mutate).not.toHaveBeenCalled();
		await user.click(
			await screen.findByRole("button", { name: "Remove plugin" }),
		);
		expect(await screen.findByText("Not installed")).toBeTruthy();
		expect(plugin.remove.mutate).toHaveBeenCalledWith({ target: "host" });
	});

	it("Remove asks first, and Cancel removes nothing", async () => {
		api.terminal.targets.list.query.mockResolvedValue([targets[0]]);
		plugin.status.query.mockResolvedValue(status());
		mount();
		await screen.findByText("Installed (1.0.0)");
		const user = userEvent.setup();
		await user.click(button("Remove") as HTMLButtonElement);
		expect(
			await screen.findByText("Remove the plugin from This host?"),
		).toBeTruthy();
		await user.click(await screen.findByRole("button", { name: "Cancel" }));
		await waitFor(() =>
			expect(
				screen.queryByText("Remove the plugin from This host?"),
			).toBeNull(),
		);
		expect(plugin.remove.mutate).not.toHaveBeenCalled();
		expect(screen.getByText("Installed (1.0.0)")).toBeTruthy();
	});

	it("says when the machine has no jq or no perl, and that neo does not install them", async () => {
		api.terminal.targets.list.query.mockResolvedValue([targets[0]]);
		plugin.status.query.mockResolvedValue(
			status({ jq: false, events: "socket" }),
		);
		mount();
		await screen.findByText("Installed (1.0.0)");
		expect(
			await screen.findByText(/jq is not installed on This host/),
		).toBeTruthy();
		expect(screen.getByText(/neod does not install it/)).toBeTruthy();
		expect(screen.getByText("Live events: by socket")).toBeTruthy();
		cleanup();
		plugin.status.query.mockResolvedValue(
			status({ perl: false, events: "spool" }),
		);
		mount();
		await screen.findByText("Installed (1.0.0)");
		expect(
			await screen.findByText(
				/perl is not installed on This host, or it lacks the IO::Socket::UNIX module/,
			),
		).toBeTruthy();
		expect(screen.getByText("Live events: by file (slower)")).toBeTruthy();
	});

	it("says why no event can arrive when the login user's home folder is not usable, and shows no live-events line", async () => {
		api.terminal.targets.list.query.mockResolvedValue([targets[0]]);
		const reasons = {
			missing: /home folder of the login user on This host does not exist/,
			"not-directory":
				/home folder of the login user on This host is not a folder/,
			"not-yours":
				/home folder of the login user on This host belongs to another user/,
		} as const;
		for (const [problem, text] of Object.entries(reasons)) {
			cleanup();
			plugin.status.query.mockResolvedValue(
				status({
					homeProblem: problem as keyof typeof reasons,
					events: "spool",
				}),
			);
			mount();
			await screen.findByText("Installed (1.0.0)");
			expect(await screen.findByText(text)).toBeTruthy();
			expect(screen.getByText(/no events reach neod/)).toBeTruthy();
			expect(screen.queryByText(/Live events/)).toBeNull();
		}
		cleanup();
		plugin.status.query.mockResolvedValue(status({ events: "spool" }));
		mount();
		await screen.findByText("Installed (1.0.0)");
		expect(screen.queryByText(/home folder of the login user/)).toBeNull();
	});

	it("says why an install failed", async () => {
		api.terminal.targets.list.query.mockResolvedValue([targets[0]]);
		plugin.install.mutate.mockRejectedValue(
			new Error("claude plugin install neo@neo-os failed on This host"),
		);
		mount();
		await screen.findByText("Not installed");
		await userEvent.setup().click(button("Install") as HTMLButtonElement);
		expect(await screen.findByText("Could not install")).toBeTruthy();
		expect(
			await screen.findByText(/claude plugin install neo@neo-os failed/),
		).toBeTruthy();
		expect(screen.getByText("Not installed")).toBeTruthy();
	});

	it("load reports what was skipped", async () => {
		api.terminal.targets.list.query.mockResolvedValue([targets[0]]);
		plugin.status.query.mockResolvedValue(status({ running: 3, notLoaded: 3 }));
		plugin.reload.mutate.mockResolvedValue({
			results: [
				{ id: "aaaaaaaaaa", outcome: "sent" },
				{ id: "bbbbbbbbbb", outcome: "busy" },
				{ id: "cccccccccc", outcome: "draft" },
				{ id: "dddddddddd", outcome: "no-claude" },
			],
		});
		mount();
		await screen.findByText("Installed (1.0.0)");
		await userEvent
			.setup()
			.click(button(/^Load into 3 running sessions/) as HTMLButtonElement);
		expect(await screen.findByText("Loaded into 1 session")).toBeTruthy();
		expect(
			await screen.findByText(
				"1 busy, 1 with text in the prompt: press Load again when they are idle.",
			),
		).toBeTruthy();
		expect(plugin.reload.mutate).toHaveBeenCalledWith({ target: "host" });
		// the row is read again: the machine now knows which sessions were loaded
		await waitFor(() =>
			expect(plugin.status.query.mock.calls.length).toBeGreaterThan(1),
		);
	});

	it("counts the other skipped outcomes as could not be read", async () => {
		api.terminal.targets.list.query.mockResolvedValue([targets[0]]);
		plugin.status.query.mockResolvedValue(status({ running: 2, notLoaded: 2 }));
		plugin.reload.mutate.mockResolvedValue({
			results: [
				{ id: "aaaaaaaaaa", outcome: "sent" },
				{ id: "bbbbbbbbbb", outcome: "sent" },
				{ id: "cccccccccc", outcome: "waiting" },
				{ id: "dddddddddd", outcome: "unreadable" },
				{ id: "eeeeeeeeee", outcome: "copy-mode" },
			],
		});
		mount();
		await screen.findByText("Installed (1.0.0)");
		await userEvent
			.setup()
			.click(button(/^Load into 2 running sessions/) as HTMLButtonElement);
		expect(await screen.findByText("Loaded into 2 sessions")).toBeTruthy();
		expect(
			await screen.findByText(
				"1 waiting for an answer, 2 could not be read: press Load again when they are idle.",
			),
		).toBeTruthy();
	});

	it("says when /reload-plugins was typed but not sent, and does not call that a skipped session", async () => {
		api.terminal.targets.list.query.mockResolvedValue([targets[0]]);
		plugin.status.query.mockResolvedValue(status());
		plugin.reload.mutate.mockResolvedValue({
			results: [
				{ id: "a", outcome: "sent" },
				{ id: "b", outcome: "waiting", pasted: true },
			],
		});
		mount();
		await screen.findByText("Installed (1.0.0)");
		await userEvent
			.setup()
			.click(button(/^Load into running sessions/) as HTMLButtonElement);
		expect(await screen.findByText("Loaded into 1 session")).toBeTruthy();
		expect(
			await screen.findByText(
				"1 with /reload-plugins left in the prompt, unsent (send or clear it in the terminal)",
			),
		).toBeTruthy();
	});

	it("says nothing was loaded when no session took it", async () => {
		api.terminal.targets.list.query.mockResolvedValue([targets[0]]);
		plugin.status.query.mockResolvedValue(status());
		plugin.reload.mutate.mockResolvedValue({ results: [] });
		mount();
		await screen.findByText("Installed (1.0.0)");
		await userEvent
			.setup()
			.click(button(/^Load into running sessions/) as HTMLButtonElement);
		expect(
			await screen.findByText("No Claude Code session was loaded"),
		).toBeTruthy();
	});

	it("is not shown without the terminal feature", async () => {
		api.features.list.query.mockResolvedValue(["home"]);
		const { container } = mount();
		await waitFor(() => expect(api.features.list.query).toHaveBeenCalled());
		expect(container.textContent).toBe("");
		expect(api.terminal.targets.list.query).not.toHaveBeenCalled();
	});
});
