import { INFRASTRUCTURE_HINT, type MachineTarget } from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ComponentProps } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ConfirmProvider } from "@/features/auth/ConfirmDialog";
import { publicHostname, WEB_DETAIL } from "@/features/docker/test-fixtures";
import { trpcError } from "@/test/errors";
import { mockViewport } from "@/test/media";
import { HostnameDialog } from "./HostnameDialog";

const mocks = vi.hoisted(() => ({
	tunnel: vi.fn(),
	providers: vi.fn(),
	add: vi.fn(),
	update: vi.fn(),
	stackGet: vi.fn(),
	stackAdd: vi.fn(),
	stackUpdate: vi.fn(),
	confirm: vi.fn(),
	totp: vi.fn(),
}));

vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		cloudflare: {
			status: { query: mocks.tunnel },
			access: { providers: { query: mocks.providers } },
		},
		machines: {
			hostnames: {
				add: { mutate: mocks.add },
				update: { mutate: mocks.update },
			},
		},
		totp: { status: { query: mocks.totp } },
		auth: {
			confirm: { mutate: mocks.confirm },
			status: { query: async () => ({}) },
		},
		stacks: {
			get: { query: mocks.stackGet },
			publishing: {
				hostnames: {
					add: { mutate: mocks.stackAdd },
					update: { mutate: mocks.stackUpdate },
				},
			},
		},
	},
}));

const TARGET: MachineTarget = {
	port: 8123,
	scheme: "http",
	tlsInsecure: false,
};

/** A running machine: it reports its address. */
const RUNNING = {
	name: "dev-debian-01",
	running: true,
	ip: "10.0.0.41",
	defaults: TARGET,
};

/** A stopped machine reports no address (`ip: null`, as the server sends it). */
const STOPPED = { ...RUNNING, running: false, ip: null };

/** A machine's public name, pinned to the address the machine had when it was saved. */
const NAME = publicHostname({
	hostname: "ha.example.org",
	id: "h-ha",
	stack: null,
	machine: "dev-debian-01",
	service: "",
	port: 8123,
	target: { host: "10.0.0.41", port: 8123, scheme: "http", tlsInsecure: false },
});

function renderDialog(
	props: Partial<ComponentProps<typeof HostnameDialog>> = {},
) {
	const onOpenChange = vi.fn();
	const queryClient = new QueryClient({
		defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
	});
	render(
		<QueryClientProvider client={queryClient}>
			<ConfirmProvider>
				<HostnameDialog
					open
					onOpenChange={onOpenChange}
					zones={["example.org"]}
					machine={RUNNING}
					{...props}
				/>
			</ConfirmProvider>
		</QueryClientProvider>,
	);
	return { onOpenChange };
}

beforeEach(() => {
	vi.clearAllMocks();
	mocks.tunnel.mockResolvedValue({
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
				known: [{ id: "otp-id", name: "One-time PIN", type: "onetimepin" }],
				checkedAt: 1,
			},
		},
	});
	mocks.providers.mockResolvedValue({
		providers: [{ id: "otp-id", name: "One-time PIN", type: "onetimepin" }],
		checkedAt: 1,
	});
	mocks.add.mockResolvedValue([]);
	mocks.update.mockResolvedValue([]);
	mockViewport(true);
});

describe("HostnameDialog for a machine", () => {
	it("adds a name with its own target: the address is the one the machine reports, pinned by the server", async () => {
		const user = userEvent.setup();
		renderDialog();
		expect(screen.getByText("10.0.0.41:8123 http")).toBeTruthy();
		await user.type(screen.getByLabelText("Subdomain"), "blog");
		await user.type(
			screen.getByLabelText("E-mail address"),
			"me@example.org{Enter}",
		);
		await user.click(screen.getByRole("button", { name: "Add address" }));
		await waitFor(() => expect(mocks.add).toHaveBeenCalledTimes(1));
		expect(mocks.add).toHaveBeenCalledWith({
			machine: "dev-debian-01",
			label: "blog",
			zone: "example.org",
			access: { mode: "access", emails: ["me@example.org"] },
			target: TARGET,
		});
	});

	it("an access-only edit of a stopped machine's name saves without a re-pin and without a start", async () => {
		const user = userEvent.setup();
		renderDialog({ machine: STOPPED, edit: NAME });
		expect(
			(
				screen.getByRole("button", {
					name: "Save changes",
				}) as HTMLButtonElement
			).disabled,
		).toBe(false);
		expect(screen.queryByText(/Start dev-debian-01 first/)).toBe(null);
		await user.type(
			screen.getByLabelText("E-mail address"),
			"ops@example.org{Enter}",
		);
		await user.click(screen.getByRole("button", { name: "Save changes" }));
		await waitFor(() => expect(mocks.update).toHaveBeenCalledTimes(1));
		// the target is absent: the server keeps the pinned address
		expect(mocks.update).toHaveBeenCalledWith({
			id: "h-ha",
			access: { mode: "access", emails: ["me@example.org", "ops@example.org"] },
		});
	});

	it("a stopped machine's name whose port changes waits for the machine: the re-pin needs its address", async () => {
		const user = userEvent.setup();
		renderDialog({ machine: STOPPED, edit: NAME });
		const port = screen.getByLabelText("Port");
		await user.clear(port);
		await user.type(port, "9000");
		expect(
			(
				screen.getByRole("button", {
					name: "Save changes",
				}) as HTMLButtonElement
			).disabled,
		).toBe(true);
		expect(screen.getByText(/Start dev-debian-01 first/)).toBeTruthy();
		expect(mocks.update).not.toHaveBeenCalled();
	});

	it("a machine the server refuses as the router offers the acknowledgement, then saves with it", async () => {
		const user = userEvent.setup();
		mocks.add
			.mockRejectedValueOnce(trpcError(INFRASTRUCTURE_HINT, "FORBIDDEN"))
			.mockResolvedValueOnce([]);
		const { onOpenChange } = renderDialog();
		expect(
			screen.queryByRole("switch", { name: "This machine is that device" }),
		).toBe(null);
		await user.type(screen.getByLabelText("Subdomain"), "dns");
		await user.type(
			screen.getByLabelText("E-mail address"),
			"me@example.org{Enter}",
		);
		await user.click(screen.getByRole("button", { name: "Add address" }));
		expect(await screen.findByText(INFRASTRUCTURE_HINT)).toBeTruthy();
		await user.click(
			screen.getByRole("switch", { name: "This machine is that device" }),
		);
		await user.click(screen.getByRole("button", { name: "Add address" }));
		await waitFor(() => expect(mocks.add).toHaveBeenCalledTimes(2));
		expect(mocks.add.mock.calls[1]?.[0]).toMatchObject({
			label: "dns",
			target: TARGET,
			acknowledgeInfrastructure: true,
		});
		await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
	});
});

describe("HostnameDialog: a change that would open an app beside its sign-in", () => {
	const WHAT =
		"At ha.example.org the app knows who is there. At web.example.org neod tells it no name, and it may treat a visitor as its owner";
	const refusing = async (input: { widen?: boolean }) => {
		if (!input.widen)
			throw trpcError(
				`${WHAT}. Send widen: true (your password is asked), or leave it as it is.`,
				"INVALID",
			);
		return [];
	};
	const WEB_NAME = publicHostname({
		hostname: "web.example.org",
		id: "h-web",
		stack: "webapp",
		service: "web",
		port: 8080,
	});

	/** A new name is typed in; an edited one is saved as it stands. */
	const typed = async (user: ReturnType<typeof userEvent.setup>) => {
		await user.type(screen.getByLabelText("Subdomain"), "blog");
		await user.type(
			screen.getByLabelText("E-mail address"),
			"me@example.org{Enter}",
		);
	};
	const ofMachine = { machine: RUNNING };
	const ofStack = { machine: undefined, stackName: "webapp" };
	const CASES = [
		{
			does: "adding a machine's name",
			call: mocks.add,
			props: ofMachine,
			fill: typed,
			button: "Add address",
		},
		{
			does: "changing a machine's name",
			call: mocks.update,
			props: { ...ofMachine, edit: NAME },
			fill: null,
			button: "Save changes",
		},
		{
			does: "adding a stack's name",
			call: mocks.stackAdd,
			props: ofStack,
			fill: typed,
			button: "Add address",
		},
		{
			does: "changing a stack's name",
			call: mocks.stackUpdate,
			props: { ...ofStack, edit: WEB_NAME },
			fill: null,
			button: "Save changes",
		},
	];

	beforeEach(() => {
		mocks.stackGet.mockResolvedValue(WEB_DETAIL);
		mocks.stackAdd.mockResolvedValue({});
		mocks.stackUpdate.mockResolvedValue({});
		mocks.totp.mockResolvedValue({ enabled: false });
		mocks.confirm.mockResolvedValue({ csrfToken: "c" });
	});

	/** Fills the dialog where needed and presses its button, once it can be pressed. */
	async function save(
		user: ReturnType<typeof userEvent.setup>,
		{ fill, button }: (typeof CASES)[number],
	) {
		if (fill) await fill(user);
		const go = screen.getByRole("button", { name: button });
		await waitFor(() => expect((go as HTMLButtonElement).disabled).toBe(false));
		await user.click(go);
	}
	const question = () =>
		screen.findByRole("dialog", { name: "Confirm it's you" });
	async function answer(
		user: ReturnType<typeof userEvent.setup>,
		password: string,
	) {
		const dialog = await question();
		await user.type(within(dialog).getByLabelText("Password"), password);
		await user.click(within(dialog).getByRole("button", { name: "Confirm" }));
	}

	it.each(CASES)(
		"$does says what would open and sends widen only after the password",
		async (at) => {
			at.call.mockImplementation(refusing);
			const user = userEvent.setup();
			const { onOpenChange } = renderDialog(at.props);
			await save(user, at);
			expect(within(await question()).getByText(`${WHAT}.`)).toBeTruthy();
			expect(at.call).toHaveBeenCalledTimes(1);
			expect(at.call.mock.calls[0]?.[0]).not.toHaveProperty("widen");
			await answer(user, "pw");
			await waitFor(() => expect(at.call).toHaveBeenCalledTimes(2));
			expect(at.call.mock.calls[1]?.[0]).toEqual({
				...(at.call.mock.calls[0]?.[0] as object),
				widen: true,
			});
			await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
		},
	);

	it.each(CASES)("$does that opens nothing asks nothing", async (at) => {
		const user = userEvent.setup();
		const { onOpenChange } = renderDialog(at.props);
		await save(user, at);
		await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
		expect(at.call).toHaveBeenCalledTimes(1);
		expect(at.call.mock.calls[0]?.[0]).not.toHaveProperty("widen");
		expect(
			screen.queryByRole("dialog", { name: "Confirm it's you" }),
		).toBeNull();
	});

	it("says that a password was wrong, and keeps what was typed", async () => {
		mocks.add.mockImplementation(refusing);
		mocks.confirm.mockRejectedValue(
			trpcError("Wrong password", "UNAUTHORIZED"),
		);
		const user = userEvent.setup();
		const { onOpenChange } = renderDialog();
		await save(user, CASES[0] as (typeof CASES)[number]);
		await answer(user, "wrong");
		const dialog = await question();
		expect(await within(dialog).findByText("Wrong password")).toBeTruthy();
		expect(mocks.add).toHaveBeenCalledTimes(1);
		await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
		expect((screen.getByLabelText("Subdomain") as HTMLInputElement).value).toBe(
			"blog",
		);
		expect(screen.getByText("me@example.org")).toBeTruthy();
		expect(onOpenChange).not.toHaveBeenCalled();
	});

	it("changes nothing when the question is cancelled", async () => {
		mocks.add.mockImplementation(refusing);
		const user = userEvent.setup();
		const { onOpenChange } = renderDialog();
		await save(user, CASES[0] as (typeof CASES)[number]);
		await user.click(
			within(await question()).getByRole("button", { name: "Cancel" }),
		);
		const go = screen.getByRole("button", { name: "Add address" });
		await waitFor(() => expect((go as HTMLButtonElement).disabled).toBe(false));
		expect(mocks.add).toHaveBeenCalledTimes(1);
		expect(onOpenChange).not.toHaveBeenCalled();
		expect(screen.queryByRole("alert")).toBeNull();
		expect(screen.queryByText(/confirmation cancelled/i)).toBeNull();
		expect((screen.getByLabelText("Subdomain") as HTMLInputElement).value).toBe(
			"blog",
		);
	});
});
