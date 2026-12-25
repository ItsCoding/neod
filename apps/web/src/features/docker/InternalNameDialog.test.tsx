import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { address as signInAddress } from "@/features/app-access/fixtures";
import { ConfirmProvider } from "@/features/auth/ConfirmDialog";
import { confirmRequiredError, trpcError } from "@/test/errors";
import { InternalNameDialog } from "./InternalNameDialog";
import { internalName } from "./test-fixtures";

const mocks = vi.hoisted(() => ({
	add: vi.fn(),
	update: vi.fn(),
	features: vi.fn(),
	get: vi.fn(),
	set: vi.fn(),
	confirm: vi.fn(),
	totp: vi.fn(),
}));

vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		features: { list: { query: mocks.features } },
		totp: { status: { query: mocks.totp } },
		auth: { confirm: { mutate: mocks.confirm } },
		network: {
			gateway: {
				route: {
					get: { query: mocks.get },
					list: { query: async () => ({ keysUrl: null, addresses: [] }) },
					set: { mutate: mocks.set },
				},
			},
		},
		stacks: {
			publishing: {
				addInternal: { mutate: mocks.add },
				updateInternal: { mutate: mocks.update },
			},
		},
	},
}));

const TARGETS = [
	{ service: "web", port: 8080 },
	{ service: "api", port: 9000 },
];

function renderDialog(
	props: Partial<Parameters<typeof InternalNameDialog>[0]> = {},
) {
	const queryClient = new QueryClient({
		defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
	});
	const onOpenChange = vi.fn();
	render(
		<QueryClientProvider client={queryClient}>
			<ConfirmProvider>
				<InternalNameDialog
					open
					onOpenChange={onOpenChange}
					stackName="webapp"
					targets={TARGETS}
					suggest="webapp"
					desktop={false}
					{...props}
				/>
			</ConfirmProvider>
		</QueryClientProvider>,
	);
	return { onOpenChange };
}

beforeEach(() => {
	mocks.add.mockReset().mockResolvedValue({});
	mocks.update.mockReset().mockResolvedValue({});
	mocks.features.mockReset().mockResolvedValue(["gateway"]);
	mocks.get.mockReset();
	mocks.set.mockReset();
	mocks.confirm.mockReset().mockResolvedValue({ csrfToken: "c" });
	mocks.totp.mockReset().mockResolvedValue({ enabled: false });
});

describe("InternalNameDialog", () => {
	it("suggests the given name and offers every service port of the stack", async () => {
		renderDialog();
		const dialog = await screen.findByRole("dialog");
		expect(
			(within(dialog).getByLabelText("Name") as HTMLInputElement).value,
		).toBe("webapp");
		const service = within(dialog).getByLabelText("Service");
		expect(
			within(service).getByRole("option", { name: "web : 8080" }),
		).toBeTruthy();
		expect(
			within(service).getByRole("option", { name: "api : 9000" }),
		).toBeTruthy();
	});

	it("refuses a name that is not a DNS label", async () => {
		const user = userEvent.setup();
		renderDialog();
		const dialog = await screen.findByRole("dialog");
		await user.clear(within(dialog).getByLabelText("Name"));
		await user.type(within(dialog).getByLabelText("Name"), "web_app");
		expect(
			within(dialog).getByText(
				"Use only a-z, 0-9 and hyphens (no dots or spaces).",
			),
		).toBeTruthy();
		expect(
			(
				within(dialog).getByRole("button", {
					name: "Add name",
				}) as HTMLButtonElement
			).disabled,
		).toBe(true);
	});

	it("adds the name with the chosen service port and access", async () => {
		const user = userEvent.setup();
		const { onOpenChange } = renderDialog();
		const dialog = await screen.findByRole("dialog");
		await user.selectOptions(
			within(dialog).getByLabelText("Service"),
			"api:9000",
		);
		await user.selectOptions(
			within(dialog).getByLabelText("Allowed networks"),
			"tailnet",
		);
		await user.click(within(dialog).getByRole("button", { name: "Add name" }));
		await waitFor(() => expect(mocks.add).toHaveBeenCalledTimes(1));
		expect(mocks.add).toHaveBeenCalledWith({
			name: "webapp",
			label: "webapp",
			service: "api",
			port: 9000,
			access: { kind: "tailnet" },
			auth: "none",
		});
		await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
	});

	it("custom networks are sent as a list of CIDR ranges", async () => {
		const user = userEvent.setup();
		renderDialog();
		const dialog = await screen.findByRole("dialog");
		await user.selectOptions(
			within(dialog).getByLabelText("Allowed networks"),
			"cidrs",
		);
		await user.type(
			within(dialog).getByLabelText("Networks"),
			"192.168.1.0/24, 100.64.0.0/10",
		);
		await user.click(within(dialog).getByRole("button", { name: "Add name" }));
		await waitFor(() => expect(mocks.add).toHaveBeenCalledTimes(1));
		expect(mocks.add.mock.calls[0]?.[0].access).toEqual({
			kind: "cidrs",
			cidrs: ["192.168.1.0/24", "100.64.0.0/10"],
		});
	});

	it("only through the neod desktop is sent as auth neod when the desktop is on", async () => {
		const user = userEvent.setup();
		renderDialog({ desktop: true });
		const dialog = await screen.findByRole("dialog");
		await user.click(
			within(dialog).getByRole("switch", {
				name: "Only through the neod desktop",
			}),
		);
		await user.click(within(dialog).getByRole("button", { name: "Add name" }));
		await waitFor(() => expect(mocks.add).toHaveBeenCalledTimes(1));
		expect(mocks.add.mock.calls[0]?.[0].auth).toBe("neo");
	});

	it("saving an edit updates that name by its id and leaves the stack alone", async () => {
		const user = userEvent.setup();
		renderDialog({
			edit: internalName({
				label: "webapp-api",
				id: "r2",
				service: "api",
				port: 9000,
				routeId: "bbbbbbbbbbbb",
			}),
			suggest: "",
		});
		const dialog = await screen.findByRole("dialog");
		const label = within(dialog).getByLabelText("Name") as HTMLInputElement;
		expect(label.value).toBe("webapp-api");
		await user.clear(label);
		await user.type(label, "api-v2");
		await user.click(
			within(dialog).getByRole("button", { name: "Save changes" }),
		);
		await waitFor(() => expect(mocks.update).toHaveBeenCalledTimes(1));
		expect(mocks.update).toHaveBeenCalledWith({
			name: "webapp",
			id: "r2",
			label: "api-v2",
			service: "api",
			port: 9000,
			access: { kind: "any" },
		});
		expect(mocks.add).not.toHaveBeenCalled();
	});

	const signInName = () =>
		internalName({
			label: "webapp",
			id: "r1",
			auth: "login",
			routeId: "aaaaaaaaaaaa",
		});

	it("saving a name that asks for sign-in sends no auth", async () => {
		const user = userEvent.setup();
		renderDialog({ edit: signInName(), desktop: true });
		const dialog = await screen.findByRole("dialog");
		expect(
			within(dialog).getByText("This address asks for sign-in with neod."),
		).toBeTruthy();
		expect(within(dialog).queryByRole("switch")).toBeNull();
		await user.click(
			within(dialog).getByRole("button", { name: "Save changes" }),
		);
		await waitFor(() => expect(mocks.update).toHaveBeenCalledTimes(1));
		expect(Object.keys(mocks.update.mock.calls[0]?.[0])).not.toContain("auth");
	});

	it("a refused save shows the server's words and saves once", async () => {
		mocks.update.mockRejectedValue(
			trpcError(
				"This address asks for sign-in with neod. Reload neod and change it under Sign-in.",
				"BAD_REQUEST",
			),
		);
		const user = userEvent.setup();
		const { onOpenChange } = renderDialog({
			edit: signInName(),
			desktop: true,
		});
		const dialog = await screen.findByRole("dialog");
		await user.click(
			within(dialog).getByRole("button", { name: "Save changes" }),
		);
		expect(
			await within(dialog).findByText(/Reload neod and change it/),
		).toBeTruthy();
		expect(mocks.update).toHaveBeenCalledTimes(1);
		expect(screen.getAllByRole("dialog")).toHaveLength(1);
		expect(onOpenChange).not.toHaveBeenCalled();
	});

	const existing = () =>
		internalName({
			label: "webapp",
			id: "r1",
			routeId: "aaaaaaaaaaaa",
			auth: "login",
		});

	/** The sign-in of that name as the server holds it, and a server that takes what it is sent. */
	function withAppLogin() {
		let stored = signInAddress({ label: "webapp" });
		mocks.features.mockResolvedValue(["app-login", "gateway"]);
		mocks.get.mockImplementation(async () => stored);
		mocks.set.mockImplementation(async (body) => {
			// as the server does: what opens is refused until it is sent with `widen`, and that asks for the password
			if (body.auth === "none" && !body.widen)
				throw trpcError(
					"This opens webapp to more: anyone who reaches the address gets in without a sign-in. Send widen: true (your password is asked), or leave it as it is.",
					"INVALID",
				);
			if (body.widen && mocks.confirm.mock.calls.length === 0)
				throw confirmRequiredError();
			stored = { ...stored, auth: body.auth, policy: body.policy ?? null };
			return stored;
		});
	}

	it("has no tabs without app-login", async () => {
		renderDialog({ edit: existing() });
		const dialog = await screen.findByRole("dialog");
		await waitFor(() => expect(mocks.features).toHaveBeenCalled());
		expect(within(dialog).queryByRole("tab")).toBeNull();
		expect(mocks.get).not.toHaveBeenCalled();
	});

	it("one save: the sign-in first, then the address without auth", async () => {
		withAppLogin();
		const order: string[] = [];
		const set = mocks.set.getMockImplementation() as (
			body: unknown,
		) => Promise<unknown>;
		mocks.set.mockImplementation((body) => {
			order.push("sign-in");
			return set(body);
		});
		mocks.update.mockImplementation(async () => order.push("address"));
		const user = userEvent.setup();
		const { onOpenChange } = renderDialog({ edit: existing(), desktop: true });
		const dialog = await screen.findByRole("dialog");
		await user.click(
			await within(dialog).findByRole("tab", { name: "Sign-in" }),
		);
		await user.click(
			await within(dialog).findByRole("switch", {
				name: "Only after a passkey",
			}),
		);
		await user.click(within(dialog).getByRole("tab", { name: "Address" }));
		await user.clear(within(dialog).getByLabelText("Name"));
		await user.type(within(dialog).getByLabelText("Name"), "webapp-new");
		await user.click(
			within(dialog).getByRole("button", { name: "Save changes" }),
		);
		await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
		expect(order).toEqual(["sign-in", "address"]);
		expect(Object.keys(mocks.update.mock.calls[0]?.[0])).not.toContain("auth");
	});

	it("saves only the sign-in when no address field changed", async () => {
		withAppLogin();
		const user = userEvent.setup();
		const { onOpenChange } = renderDialog({ edit: existing(), desktop: true });
		const dialog = await screen.findByRole("dialog");
		await user.click(
			await within(dialog).findByRole("tab", { name: "Sign-in" }),
		);
		await user.click(
			await within(dialog).findByRole("switch", {
				name: "Only after a passkey",
			}),
		);
		await user.click(
			within(dialog).getByRole("button", { name: "Save changes" }),
		);
		await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
		expect(mocks.set).toHaveBeenCalledTimes(1);
		expect(mocks.update).not.toHaveBeenCalled();
	});

	it("a cancelled password saves neither", async () => {
		withAppLogin();
		const user = userEvent.setup();
		const { onOpenChange } = renderDialog({ edit: existing(), desktop: true });
		const dialog = await screen.findByRole("dialog");
		await user.clear(within(dialog).getByLabelText("Name"));
		await user.type(within(dialog).getByLabelText("Name"), "webapp-new");
		await user.click(
			await within(dialog).findByRole("tab", { name: "Sign-in" }),
		);
		await user.click(
			await within(dialog).findByRole("radio", { name: /No sign-in at neod/ }),
		);
		await user.click(
			within(dialog).getByRole("button", { name: "Save changes" }),
		);
		const confirm = await screen.findByRole("dialog", {
			name: "Confirm it's you",
		});
		await user.click(within(confirm).getByRole("button", { name: "Cancel" }));
		await waitFor(() => expect(confirm.isConnected).toBe(false));
		expect(mocks.set).toHaveBeenCalledTimes(1);
		expect(mocks.update).not.toHaveBeenCalled();
		expect(onOpenChange).not.toHaveBeenCalled();
	});

	it("a cancelled password for the address itself shows no error", async () => {
		mocks.update.mockRejectedValue(confirmRequiredError());
		const user = userEvent.setup();
		const { onOpenChange } = renderDialog({ edit: existing(), desktop: true });
		const dialog = await screen.findByRole("dialog");
		await user.clear(within(dialog).getByLabelText("Name"));
		await user.type(within(dialog).getByLabelText("Name"), "webapp-new");
		await user.click(
			within(dialog).getByRole("button", { name: "Save changes" }),
		);
		const confirm = await screen.findByRole("dialog", {
			name: "Confirm it's you",
		});
		await user.click(within(confirm).getByRole("button", { name: "Cancel" }));
		await waitFor(() => expect(confirm.isConnected).toBe(false));
		expect(dialog.textContent).not.toContain("cancelled");
		expect(within(dialog).queryByRole("alert")).toBeNull();
		expect(onOpenChange).not.toHaveBeenCalled();
	});

	it("with app-login, a new name keeps the switch and says when sign-in can be chosen", async () => {
		mocks.features.mockResolvedValue(["app-login", "gateway"]);
		renderDialog({ desktop: true });
		const dialog = await screen.findByRole("dialog");
		expect(
			await within(dialog).findByText(
				"You can choose how visitors sign in once the name exists.",
			),
		).toBeTruthy();
		expect(within(dialog).getByRole("switch")).toBeTruthy();
		expect(within(dialog).queryByRole("tab")).toBeNull();
	});

	it("with app-login, a name without a route yet says to deploy the stack", async () => {
		mocks.features.mockResolvedValue(["app-login", "gateway"]);
		renderDialog({
			edit: internalName({ label: "webapp", id: "r1", routeId: null }),
			desktop: true,
		});
		const dialog = await screen.findByRole("dialog");
		expect(
			await within(dialog).findByText("Deploy the stack to set its sign-in."),
		).toBeTruthy();
		expect(within(dialog).queryByRole("switch")).toBeNull();
		expect(within(dialog).queryByRole("tab")).toBeNull();
	});

	it("with app-login, a switched-off name says how to set its sign-in and sends no auth", async () => {
		mocks.features.mockResolvedValue(["app-login", "gateway"]);
		const user = userEvent.setup();
		renderDialog({
			edit: internalName({ label: "webapp", id: "r1", enabled: false }),
			desktop: true,
		});
		const dialog = await screen.findByRole("dialog");
		expect(
			await within(dialog).findByText("Switch the name on to set its sign-in."),
		).toBeTruthy();
		expect(within(dialog).queryByRole("switch")).toBeNull();
		await user.click(
			within(dialog).getByRole("button", { name: "Save changes" }),
		);
		await waitFor(() => expect(mocks.update).toHaveBeenCalledTimes(1));
		expect(Object.keys(mocks.update.mock.calls[0]?.[0])).not.toContain("auth");
	});
});

describe("InternalNameDialog: a name that would open an app beside its sign-in", () => {
	const WHAT =
		"wiki.lab.example.org asks for sign-in with neod, and api would be open beside it";
	const refusing = async (input: { widen?: boolean }) => {
		if (!input.widen)
			throw trpcError(
				`${WHAT}. Send widen: true (your password is asked), or switch that sign-in off first.`,
				"INVALID",
			);
		return {};
	};

	it.each([
		{ does: "adding a name", call: mocks.add, props: {}, button: "Add name" },
		{
			does: "changing a name",
			call: mocks.update,
			props: {
				edit: internalName({ label: "webapp", id: "r1", auth: "none" }),
			},
			button: "Save changes",
		},
	])(
		"$does says what would open and sends widen after the password",
		async ({ call, props, button }) => {
			call.mockImplementation(refusing);
			const user = userEvent.setup();
			const { onOpenChange } = renderDialog(props);
			const dialog = await screen.findByRole("dialog");
			await user.click(within(dialog).getByRole("button", { name: button }));
			const question = await screen.findByRole("dialog", {
				name: "Confirm it's you",
			});
			expect(within(question).getByText(`${WHAT}.`)).toBeTruthy();
			expect(call).toHaveBeenCalledTimes(1);
			await user.type(within(question).getByLabelText("Password"), "pw");
			await user.click(
				within(question).getByRole("button", { name: "Confirm" }),
			);
			await waitFor(() => expect(call).toHaveBeenCalledTimes(2));
			expect(call.mock.calls[1]?.[0]).toEqual({
				...(call.mock.calls[0]?.[0] as object),
				widen: true,
			});
			await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
		},
	);
});
