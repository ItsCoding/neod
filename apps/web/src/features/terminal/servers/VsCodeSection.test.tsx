import type { SshServerVsCode } from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "@/components/ui/toast";
import { ConfirmProvider } from "@/features/auth/ConfirmDialog";
import { confirmRequiredError, trpcError } from "@/test/errors";
import { keySignIn, passwordSignIn, server } from "./fixtures.test.support";
import { RemoveServerDialog } from "./RemoveServerDialog";
import { VsCodeSection } from "./VsCodeSection";

const mocks = vi.hoisted(() => ({
	vscode: vi.fn(),
	vscodeOn: vi.fn(),
	vscodeOff: vi.fn(),
	claude: vi.fn(),
	confirm: vi.fn(),
	totpStatus: vi.fn(),
	features: vi.fn(),
}));

vi.mock("@/lib/features", () => ({ useFeatures: () => mocks.features() }));
vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		auth: { confirm: { mutate: mocks.confirm } },
		totp: { status: { query: mocks.totpStatus } },
		sshServers: {
			claude: { query: mocks.claude },
			vscode: { query: mocks.vscode },
			vscodeOn: { mutate: mocks.vscodeOn },
			vscodeOff: { mutate: mocks.vscodeOff },
		},
	},
}));

const OFF: SshServerVsCode = { on: false, left: false, note: null };
const ON: SshServerVsCode = { on: true, left: false, note: null };

const web = server();

function open(children = <VsCodeSection server={web} />) {
	const client = new QueryClient();
	render(
		<QueryClientProvider client={client}>
			<ToastProvider>
				<ConfirmProvider>{children}</ConfirmProvider>
			</ToastProvider>
		</QueryClientProvider>,
	);
}

const toggle = () =>
	screen.getByRole("switch", { name: "VS Code" }) as HTMLInputElement;
const loaded = () => waitFor(() => expect(toggle().disabled).toBe(false));

beforeEach(() => {
	mocks.features.mockReturnValue(["terminal", "terminal.servers", "vscode"]);
	mocks.vscode.mockResolvedValue(OFF);
	mocks.claude.mockResolvedValue({
		on: false,
		left: false,
		check: null,
		listening: false,
		note: null,
	});
	mocks.totpStatus.mockResolvedValue({ enabled: false });
	mocks.confirm.mockResolvedValue({});
});
afterEach(() => {
	cleanup();
	vi.resetAllMocks();
});

const START =
	"Open in VS Code for sessions here. Installs a VS Code server for the user “user” on this server, runs it only while it is used, and ";

describe("the VS Code section of a saved server", () => {
	it.each([
		[
			"neod's own key",
			keySignIn(),
			"lets neod's key open connections to that program: the key may then forward ports there.",
		],
		[
			"a key of the owner's",
			keySignIn({ source: "vault", vaultKeyName: "work" }),
			"connects to that program with your key “work”. neod changes nothing in authorized_keys.",
		],
		[
			"a saved password",
			passwordSignIn(),
			"connects to that program over the sign-in with your saved password. Nothing in authorized_keys is changed.",
		],
	])("is off and says what it does with %s", async (_, signIn, end) => {
		open(<VsCodeSection server={server({ signIn })} />);
		await loaded();
		expect(toggle().checked).toBe(false);
		expect(screen.getByText(`${START}${end}`)).toBeTruthy();
		expect(screen.queryByRole("button")).toBeNull();
	});

	it("switches on after password and code", async () => {
		mocks.vscodeOn
			.mockRejectedValueOnce(confirmRequiredError())
			.mockImplementation(async () => {
				// the section reads again after a change
				mocks.vscode.mockResolvedValue(ON);
				return ON;
			});
		open();
		await loaded();
		await userEvent.click(toggle());
		await userEvent.type(await screen.findByLabelText("Password"), "secret");
		await userEvent.click(screen.getByRole("button", { name: "Confirm" }));
		await waitFor(() => expect(toggle().checked).toBe(true));
		expect(mocks.vscodeOn).toHaveBeenLastCalledWith({ id: web.id });
	});

	it("says why it could not be switched on", async () => {
		mocks.vscodeOn.mockRejectedValue(
			trpcError(
				"Not switched on. tar is not installed on the machine.",
				"CONFLICT",
			),
		);
		open();
		await loaded();
		await userEvent.click(toggle());
		expect(await screen.findByText(/tar is not installed/)).toBeTruthy();
		expect(toggle().checked).toBe(false);
	});

	it("says what may still be there, and removes it on request", async () => {
		mocks.vscode.mockResolvedValue({
			...OFF,
			left: true,
			note: "VS Code server may still be on web-02 for the user “user”.",
		});
		mocks.vscodeOff.mockResolvedValue(OFF);
		open();
		expect(await screen.findByText(/may still be on web-02/)).toBeTruthy();
		mocks.vscode.mockResolvedValue(OFF);
		await userEvent.click(
			screen.getByRole("button", { name: "Remove it from the server" }),
		);
		await waitFor(() =>
			expect(screen.queryByText(/may still be on/)).toBeNull(),
		);
		expect(mocks.vscodeOff).toHaveBeenCalledWith({ id: web.id });
	});

	it("the removal question says that VS Code is taken off first", async () => {
		mocks.vscode.mockResolvedValue(ON);
		open(
			<RemoveServerDialog
				server={web}
				servers={[web]}
				onClose={() => {}}
				onRemoved={() => {}}
			/>,
		);
		const said = await screen.findByText(
			/neod first stops the VS Code it has open on web-02/,
		);
		// true also where the folders are kept for somebody else of the account (`docs/ssh-servers.md`)
		expect(said.textContent).toContain(
			"only when nothing else that uses the account of “user” needs them; otherwise, and when web-02 does not answer, they stay.",
		);
	});

	it("asks nothing about VS Code in the removal question while the feature is off", async () => {
		mocks.features.mockReturnValue(["terminal", "terminal.servers"]);
		open(
			<RemoveServerDialog
				server={web}
				servers={[web]}
				onClose={() => {}}
				onRemoved={() => {}}
			/>,
		);
		await waitFor(() => expect(mocks.claude).toHaveBeenCalled());
		expect(mocks.vscode).not.toHaveBeenCalled();
	});
});
