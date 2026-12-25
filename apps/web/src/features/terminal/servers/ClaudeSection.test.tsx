import type { SshServerClaude } from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "@/components/ui/toast";
import { ConfirmProvider } from "@/features/auth/ConfirmDialog";
import { confirmRequiredError, trpcError } from "@/test/errors";
import { ClaudeSection } from "./ClaudeSection";
import { server } from "./fixtures.test.support";
import { RemoveServerDialog } from "./RemoveServerDialog";

const mocks = vi.hoisted(() => ({
	claude: vi.fn(),
	claudeOn: vi.fn(),
	claudeOff: vi.fn(),
	claudeUpdate: vi.fn(),
	confirm: vi.fn(),
	totpStatus: vi.fn(),
}));

vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		auth: { confirm: { mutate: mocks.confirm } },
		totp: { status: { query: mocks.totpStatus } },
		sshServers: {
			claude: { query: mocks.claude },
			claudeOn: { mutate: mocks.claudeOn },
			claudeOff: { mutate: mocks.claudeOff },
			claudeUpdate: { mutate: mocks.claudeUpdate },
		},
	},
}));

const OFF: SshServerClaude = {
	on: false,
	left: false,
	check: null,
	listening: false,
	note: null,
};
const CHECK = {
	claude: true,
	jq: true,
	perl: true,
	tmux: true,
	plugin: "installed" as const,
};
const ON: SshServerClaude = { ...OFF, on: true, check: CHECK, listening: true };

const web = server();

function open(children = <ClaudeSection server={web} />) {
	const client = new QueryClient();
	render(
		<QueryClientProvider client={client}>
			<ToastProvider>
				<ConfirmProvider>{children}</ConfirmProvider>
			</ToastProvider>
		</QueryClientProvider>,
	);
}

const remove = () =>
	open(
		<RemoveServerDialog
			server={web}
			servers={[web]}
			onClose={() => {}}
			onRemoved={() => {}}
		/>,
	);

const toggle = () => screen.getByRole("switch", { name: "Claude Code" });
const isChecked = () => (toggle() as HTMLInputElement).checked;
const isDisabled = () => (toggle() as HTMLInputElement).disabled;
const loaded = () => waitFor(() => expect(isDisabled()).toBe(false));

beforeEach(() => {
	mocks.claude.mockResolvedValue(OFF);
	mocks.totpStatus.mockResolvedValue({ enabled: false });
	mocks.confirm.mockResolvedValue({});
});
afterEach(() => {
	cleanup();
	vi.resetAllMocks();
});

describe("the Claude Code section of a saved server", () => {
	it("is off, says what it does and for whom, and nags about nothing", async () => {
		open();
		await loaded();
		expect(isChecked()).toBe(false);
		expect(
			screen.getByText(
				`Shows when Claude works, needs you or is finished, and sends a message to your devices. In the terminals neod has there, its conversations are shown as a chat you can read and write in, and you can switch on answering its dialogs from neod. Installs neod's plugin for the user “${web.user}” on this server.`,
			),
		).toBeTruthy();
		expect(screen.queryByRole("button")).toBeNull();
	});

	it("switches on after password and code, and then says that it hears the server", async () => {
		mocks.claudeOn
			.mockRejectedValueOnce(confirmRequiredError())
			.mockResolvedValue(ON);
		open();
		await loaded();
		await userEvent.click(toggle());
		await userEvent.type(await screen.findByLabelText("Password"), "secret");
		await userEvent.click(screen.getByRole("button", { name: "Confirm" }));
		await waitFor(() => expect(isChecked()).toBe(true));
		expect(mocks.claudeOn).toHaveBeenLastCalledWith({ id: web.id });
		expect(screen.getByText(`neod hears from ${web.name}.`)).toBeTruthy();
	});

	it("says plainly what is missing when it cannot be switched on", async () => {
		mocks.claudeOn.mockRejectedValue(
			trpcError(
				"Not switched on. Missing on web-02 for the user “user”: tmux.",
				"CONFLICT",
			),
		);
		open();
		await loaded();
		await userEvent.click(toggle());
		expect(await screen.findByText(/Missing on web-02.*: tmux\./)).toBeTruthy();
		expect(isChecked()).toBe(false);
	});

	it("shows why nothing is heard and what is missing there", async () => {
		mocks.claude.mockResolvedValue({
			...ON,
			listening: false,
			note: "neod listens while a session in tmux runs on web-02.",
			check: { ...CHECK, jq: false },
		});
		open();
		await loaded();
		expect(isChecked()).toBe(true);
		expect(screen.getByText(/while a session in tmux runs/)).toBeTruthy();
		expect(screen.getByText(/jq is missing/)).toBeTruthy();
	});

	it("offers Update for another version of the plugin and installs only on the click", async () => {
		mocks.claude.mockResolvedValue({
			...ON,
			check: { ...CHECK, plugin: "outdated" },
		});
		mocks.claudeUpdate.mockResolvedValue(ON);
		open();
		const update = await screen.findByRole("button", { name: "Update" });
		expect(mocks.claudeUpdate).not.toHaveBeenCalled();
		await userEvent.click(update);
		await waitFor(() =>
			expect(screen.queryByRole("button", { name: "Update" })).toBeNull(),
		);
		expect(mocks.claudeUpdate).toHaveBeenCalledWith({ id: web.id });
	});

	const stays = `neod's Claude Code plugin stays on ${web.name} for the user “${web.user}”: removing the server does not take it off.`;
	const sentence = () =>
		screen.queryAllByText(/Claude Code plugin stays/).map((p) => p.textContent);

	it.each([
		["on", ON],
		["left behind", { ...OFF, left: true }],
	])(
		"the removal question says that the plugin stays when the switch is %s",
		async (_what, state) => {
			mocks.claude.mockResolvedValue(state);
			remove();
			await waitFor(() => expect(sentence()).toEqual([stays]));
		},
	);

	it("the removal question says nothing of a plugin when the switch was never on", async () => {
		remove();
		await waitFor(() => expect(mocks.claude).toHaveBeenCalled());
		expect(sentence()).toEqual([]);
	});

	// a look is a sign-in, and to a server that sleeps the answer takes long: opening the question does neither
	it("the removal question asks for the switch alone, not for a look at the server", async () => {
		mocks.claude.mockResolvedValue(ON);
		remove();
		await waitFor(() => expect(sentence()).toEqual([stays]));
		expect(mocks.claude.mock.calls).toEqual([[{ id: web.id, look: false }]]);
	});

	it("says what stays on a server that was away, and removes it on request", async () => {
		mocks.claude.mockResolvedValue({ ...OFF, left: true });
		mocks.claudeOff.mockResolvedValue(OFF);
		open();
		expect(
			await screen.findByText(/~\/\.config\/neo\/claude-marketplace/),
		).toBeTruthy();
		expect(isChecked()).toBe(false);
		await userEvent.click(
			screen.getByRole("button", { name: "Remove it from the server" }),
		);
		await waitFor(() =>
			expect(screen.queryByText(/claude-marketplace/)).toBeNull(),
		);
		expect(mocks.claudeOff).toHaveBeenCalledWith({ id: web.id });
	});
});
