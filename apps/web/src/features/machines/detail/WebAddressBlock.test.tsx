import { INFRASTRUCTURE_HINT } from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	createMemoryHistory,
	createRootRoute,
	createRouter,
	RouterProvider,
} from "@tanstack/react-router";
import {
	type RenderOptions,
	render,
	screen,
	waitFor,
	within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";
import { ToastProvider } from "@/components/ui/toast";
import {
	address as signInAddress,
	list as signInList,
} from "@/features/app-access/fixtures";
import { ConfirmProvider } from "@/features/auth/ConfirmDialog";
import { DEBIAN, detailOf } from "@/features/machines/test-fixtures";
import { gatewayStatus } from "@/features/settings/network/fixtures";
import { confirmRequiredError, trpcError } from "@/test/errors";
import { keptApp } from "@/test/kept-app";
import { WebAddressBlock } from "./WebAddressBlock";

const mocks = vi.hoisted(() => ({
	features: vi.fn(),
	gateway: vi.fn(),
	get: vi.fn(),
	set: vi.fn(),
	remove: vi.fn(),
	verify: vi.fn(),
	confirm: vi.fn(),
	totpStatus: vi.fn(),
	signIn: vi.fn(),
}));

vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		features: { list: { query: mocks.features } },
		auth: { confirm: { mutate: mocks.confirm } },
		totp: { status: { query: mocks.totpStatus } },
		network: {
			gateway: {
				status: { query: mocks.gateway },
				route: { list: { query: mocks.signIn } },
			},
		},
		machines: {
			webAddress: {
				get: { query: mocks.get },
				set: { mutate: mocks.set },
				remove: { mutate: mocks.remove },
				verify: { mutate: mocks.verify },
			},
		},
	},
}));

/** A saved web address as the server lists it (one route, one slot). */
const SAVED = {
	slot: "aaaaaaaaaaaa",
	label: "dev",
	port: 3000,
	scheme: "http" as const,
	tlsInsecure: false,
	auth: "none" as const,
	ip: "10.0.0.41",
	url: "https://dev.lab.example.org",
	ipMismatch: null,
};

/** A second address of the same machine: another route with its own slot and port. */
const SECOND = {
	slot: "bbbbbbbbbbbb",
	label: "dev-tls",
	port: 9000,
	scheme: "https" as const,
	tlsInsecure: false,
	auth: "none" as const,
	ip: "10.0.0.41",
	url: "https://dev-tls.lab.example.org",
	ipMismatch: null,
};

function renderBlock(
	state: "running" | "stopped" = "running",
	wrapper?: RenderOptions["wrapper"],
) {
	const machine = detailOf({ ...DEBIAN, state });
	const root = createRootRoute({
		component: () => (
			<ToastProvider>
				<ConfirmProvider>
					<WebAddressBlock m={machine} />
				</ConfirmProvider>
			</ToastProvider>
		),
	});
	const router = createRouter({
		routeTree: root,
		history: createMemoryHistory({ initialEntries: ["/"] }),
	});
	const queryClient = new QueryClient({
		defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
	});
	const view = render(
		<QueryClientProvider client={queryClient}>
			<RouterProvider router={router} />
		</QueryClientProvider>,
		{ wrapper },
	);
	return { machine, ...view };
}

/** The saved addresses, one element per row, in the order the server lists them. */
const rows = () =>
	Array.from(document.querySelectorAll<HTMLElement>(".mch-webrow"));

beforeEach(() => {
	vi.clearAllMocks();
	mocks.features.mockResolvedValue([
		"machines",
		"gateway",
		"machines.web-address",
	]);
	mocks.gateway.mockResolvedValue(gatewayStatus());
	mocks.get.mockResolvedValue([]);
	mocks.set.mockResolvedValue(SAVED);
	mocks.remove.mockResolvedValue({ ok: true });
	mocks.verify.mockResolvedValue({
		at: 1,
		upstream: "ok",
		gateway: { status: 200, ms: 4 },
		certificate: "ok",
		message: "The name works",
	});
	mocks.confirm.mockResolvedValue({ csrfToken: "fresh" });
	mocks.totpStatus.mockResolvedValue({
		enabled: false,
		recoveryCodesRemaining: 0,
	});
});

describe("WebAddressBlock", () => {
	it("is not there without both features, and asks the server nothing", async () => {
		mocks.features.mockResolvedValue(["machines", "gateway"]);
		renderBlock();
		await waitFor(() => expect(mocks.features).toHaveBeenCalled());
		expect(
			screen.queryByRole("button", { name: "Add web address" }),
		).toBeNull();
		expect(mocks.get).not.toHaveBeenCalled();
	});

	it("is empty by default and says the machine is not published", async () => {
		renderBlock();
		expect(
			await screen.findByText(/The machine is not published on the gateway/),
		).toBeTruthy();
		expect(
			screen.getByRole("button", { name: "Add web address" }),
		).toBeTruthy();
	});

	it("lists every web address with its scheme, port and URL", async () => {
		mocks.get.mockResolvedValue([SAVED, SECOND]);
		renderBlock();
		expect(await screen.findByText("http:3000")).toBeTruthy();
		expect(screen.getByText("https:9000")).toBeTruthy();
		expect(screen.getByText("https://dev-tls.lab.example.org")).toBeTruthy();
		expect(rows()).toHaveLength(2);
	});

	it("lets the buttons of a row wrap on a narrow screen (flex-wrap is `wrap-f`; `wrap` is the page container and wraps nothing)", async () => {
		mocks.get.mockResolvedValue([SAVED]);
		renderBlock();
		await screen.findByText("http:3000");
		const line = rows()[0]?.firstElementChild as HTMLElement;
		expect(line.classList.contains("wrap-f")).toBe(true);
		expect(line.classList.contains("wrap")).toBe(false);
	});

	it("adds an address without a slot", async () => {
		const user = userEvent.setup();
		renderBlock();
		await user.click(
			await screen.findByRole("button", { name: "Add web address" }),
		);
		await user.type(screen.getByLabelText("Name"), "newapp");
		await user.click(screen.getByRole("button", { name: "Add web address" }));
		await waitFor(() => expect(mocks.set).toHaveBeenCalledTimes(1));
		const sent = mocks.set.mock.calls[0]?.[0];
		expect(sent).toMatchObject({
			name: "dev-debian-01",
			label: "newapp",
			port: 8080,
			scheme: "http",
			tlsInsecure: false,
		});
		expect(sent).not.toHaveProperty("slot");
	});

	it("edits one address by its slot and leaves the others alone", async () => {
		mocks.get.mockResolvedValue([SAVED, SECOND]);
		const user = userEvent.setup();
		renderBlock();
		await screen.findByText("http:3000");
		await user.click(
			within(rows()[0] as HTMLElement).getByRole("button", { name: "Edit" }),
		);
		const port = screen.getByLabelText("Port");
		await user.clear(port);
		await user.type(port, "3001");
		await user.click(screen.getByRole("button", { name: "Save" }));
		await waitFor(() => expect(mocks.set).toHaveBeenCalledTimes(1));
		expect(mocks.set.mock.calls[0]?.[0]).toMatchObject({
			name: "dev-debian-01",
			slot: "aaaaaaaaaaaa",
			label: "dev",
			port: 3001,
		});
	});

	it("removes one address by its slot only after a confirmation that says the public addresses stay", async () => {
		mocks.get.mockResolvedValue([SAVED, SECOND]);
		const user = userEvent.setup();
		renderBlock();
		await screen.findByText("https:9000");
		await user.click(
			within(rows()[1] as HTMLElement).getByRole("button", { name: "Remove" }),
		);
		expect(mocks.remove).not.toHaveBeenCalled();
		const dialog = await screen.findByRole("dialog");
		expect(
			within(dialog).getByText(/dev-tls\.lab\.example\.org stops working/),
		).toBeTruthy();
		expect(
			within(dialog).getByText(/The machine's public addresses stay\./),
		).toBeTruthy();
		await user.click(
			within(dialog).getByRole("button", { name: "Remove address" }),
		);
		await waitFor(() => expect(mocks.remove).toHaveBeenCalledTimes(1));
		expect(mocks.remove).toHaveBeenCalledWith({
			name: "dev-debian-01",
			slot: "bbbbbbbbbbbb",
			opId: expect.any(String),
		});
	});

	it("removes an address with the sign-in after the server's sentence and the password", async () => {
		mocks.get.mockResolvedValue([{ ...SAVED, auth: "login" }]);
		const what =
			"dev asks for sign-in with neod, and an address made after it would be open";
		mocks.remove.mockImplementation(async (body: { widen?: true }) => {
			if (!body.widen)
				throw trpcError(
					`${what}. Send widen: true (your password is asked), or leave it as it is.`,
					"INVALID",
				);
			return { ok: true };
		});
		const user = userEvent.setup();
		renderBlock();
		await screen.findByText("http:3000");
		await user.click(
			within(rows()[0] as HTMLElement).getByRole("button", { name: "Remove" }),
		);
		const dialog = await screen.findByRole("dialog");
		expect(
			within(dialog).getByText(/The guests you gave it lose it\./),
		).toBeTruthy();
		await user.click(
			within(dialog).getByRole("button", { name: "Remove address" }),
		);
		const question = await screen.findByRole("dialog", {
			name: "Confirm it's you",
		});
		expect(within(question).getByText(`${what}.`)).toBeTruthy();
		await user.type(within(question).getByLabelText("Password"), "pw");
		await user.click(within(question).getByRole("button", { name: "Confirm" }));
		await waitFor(() => expect(mocks.remove).toHaveBeenCalledTimes(2));
		expect(mocks.remove.mock.calls[1]?.[0]).toEqual({
			name: "dev-debian-01",
			slot: "aaaaaaaaaaaa",
			opId: expect.any(String),
			widen: true,
		});
		expect(screen.queryByText(/switch.*sign-in off/i)).toBeNull();
	});

	it("verify prints the gateway's sentence in its row", async () => {
		mocks.get.mockResolvedValue([SAVED]);
		const user = userEvent.setup();
		renderBlock();
		await screen.findByText("http:3000");
		await user.click(
			within(rows()[0] as HTMLElement).getByRole("button", { name: "Verify" }),
		);
		expect(await screen.findByText("The name works")).toBeTruthy();
		expect(mocks.verify).toHaveBeenCalledWith({
			name: "dev-debian-01",
			slot: "aaaaaaaaaaaa",
		});
	});

	it("saving needs a running machine", async () => {
		const user = userEvent.setup();
		renderBlock("stopped");
		await user.click(
			await screen.findByRole("button", { name: "Add web address" }),
		);
		await user.type(screen.getByLabelText("Name"), "dev");
		expect(
			(
				screen.getByRole("button", {
					name: "Add web address",
				}) as HTMLButtonElement
			).disabled,
		).toBe(true);
		expect(
			screen.getByText(/Start dev-debian-01 to publish the address/),
		).toBeTruthy();
	});

	it("a changed machine address is a notice, and Save again re-pins that address", async () => {
		mocks.get.mockResolvedValue([
			{
				...SAVED,
				ipMismatch:
					"dev-debian-01 now reports 10.0.0.99; save again to follow it",
			},
		]);
		const user = userEvent.setup();
		renderBlock();
		expect(
			await screen.findByText(/now reports 10.0.0.99; save again/),
		).toBeTruthy();
		await user.click(
			within(rows()[0] as HTMLElement).getByRole("button", { name: "Edit" }),
		);
		await user.click(screen.getByRole("button", { name: "Save again" }));
		await waitFor(() => expect(mocks.set).toHaveBeenCalledTimes(1));
		expect(mocks.set.mock.calls[0]?.[0]).toMatchObject({
			slot: "aaaaaaaaaaaa",
			label: "dev",
			port: 3000,
		});
	});

	it("rejects a port outside 1 to 65535", async () => {
		const user = userEvent.setup();
		renderBlock();
		await user.click(
			await screen.findByRole("button", { name: "Add web address" }),
		);
		await user.type(screen.getByLabelText("Name"), "dev");
		const port = screen.getByLabelText("Port");
		await user.clear(port);
		await user.type(port, "70000");
		expect(screen.getByText("Use a port from 1 to 65535.")).toBeTruthy();
		expect(
			(
				screen.getByRole("button", {
					name: "Add web address",
				}) as HTMLButtonElement
			).disabled,
		).toBe(true);
	});

	it("offers the self-signed switch for https only", async () => {
		const user = userEvent.setup();
		renderBlock();
		await user.click(
			await screen.findByRole("button", { name: "Add web address" }),
		);
		expect(
			screen.queryByRole("switch", {
				name: "Accept a self-signed certificate",
			}),
		).toBeNull();
		await user.selectOptions(
			screen.getByLabelText("The machine speaks"),
			"https",
		);
		expect(
			screen.getByRole("switch", { name: "Accept a self-signed certificate" }),
		).toBeTruthy();
	});

	it("offers the acknowledgement only after the server refused the router or a nameserver address", async () => {
		mocks.set.mockRejectedValueOnce(
			trpcError(
				`dev-debian-01 reports 192.168.1.53, which is a DNS server of this host; that is not the machine's own address unless the machine is that device. ${INFRASTRUCTURE_HINT}`,
				"CONFLICT",
			),
		);
		const user = userEvent.setup();
		renderBlock();
		await user.click(
			await screen.findByRole("button", { name: "Add web address" }),
		);
		await user.type(screen.getByLabelText("Name"), "pihole");
		expect(screen.queryByRole("switch", { name: /is that device/ })).toBeNull();
		await user.click(screen.getByRole("button", { name: "Add web address" }));
		expect(await screen.findByText(/a DNS server of this host/)).toBeTruthy();
		expect(mocks.set).toHaveBeenLastCalledWith(
			expect.not.objectContaining({ acknowledgeInfrastructure: true }),
		);
		await user.click(screen.getByRole("switch", { name: /is that device/ }));
		await user.click(screen.getByRole("button", { name: "Add web address" }));
		await waitFor(() => expect(mocks.set).toHaveBeenCalledTimes(2));
		expect(mocks.set).toHaveBeenLastCalledWith(
			expect.objectContaining({ acknowledgeInfrastructure: true }),
		);
	});

	it("shows the server's reason, such as a name already in use", async () => {
		mocks.set.mockRejectedValueOnce(
			trpcError("The label dev is already in use", "CONFLICT"),
		);
		const user = userEvent.setup();
		renderBlock();
		await user.click(
			await screen.findByRole("button", { name: "Add web address" }),
		);
		await user.type(screen.getByLabelText("Name"), "dev");
		await user.click(screen.getByRole("button", { name: "Add web address" }));
		expect(
			await screen.findByText("The label dev is already in use"),
		).toBeTruthy();
	});

	it("stops offering a new address at the limit of ten", async () => {
		mocks.get.mockResolvedValue(
			Array.from({ length: 10 }, (_, i) => ({
				...SAVED,
				slot: `s${String(i).padStart(11, "0")}`,
				label: `dev-${i}`,
				port: 3000 + i,
			})),
		);
		renderBlock();
		await screen.findByText("http:3009");
		expect(
			screen.queryByRole("button", { name: "Add web address" }),
		).toBeNull();
	});

	it("asks for the password again after the sign-in prompt", async () => {
		mocks.set.mockRejectedValueOnce(confirmRequiredError());
		const user = userEvent.setup();
		renderBlock();
		await user.click(
			await screen.findByRole("button", { name: "Add web address" }),
		);
		await user.type(screen.getByLabelText("Name"), "dev");
		await user.click(screen.getByRole("button", { name: "Add web address" }));
		expect(await screen.findByRole("dialog")).toBeTruthy();
	});

	it("shows the sign-in badges without the desktop services", async () => {
		mocks.features.mockResolvedValue([
			"machines",
			"gateway",
			"machines.web-address",
			"app-login",
		]);
		mocks.get.mockResolvedValue([SAVED]);
		mocks.signIn.mockResolvedValue(
			signInList(
				signInAddress({
					label: SAVED.label,
					owner: { kind: "machine", uuid: DEBIAN.id },
					auth: "none",
					policy: null,
				}),
				// another machine's address of the same name is not this one
				signInAddress({
					id: "cccccccccccc",
					label: SAVED.label,
					owner: {
						kind: "machine",
						uuid: "00000000-0000-4000-8000-000000000000",
					},
				}),
			),
		);
		renderBlock();
		expect(
			await screen.findByRole("button", { name: "No sign-in at neod" }),
		).toBeTruthy();
		expect(
			screen.queryByRole("button", { name: "Sign in with neod" }),
		).toBeNull();
	});

	it("asks and shows nothing new without app-login", async () => {
		mocks.get.mockResolvedValue([SAVED]);
		renderBlock();
		await screen.findByText("http:3000");
		expect(mocks.signIn).not.toHaveBeenCalled();
		expect(
			screen.queryByRole("button", { name: /sign-in|neod desktop/i }),
		).toBeNull();
	});

	it("has no accessibility violations", async () => {
		mocks.get.mockResolvedValue([SAVED, SECOND]);
		const { container } = renderBlock();
		await screen.findByText("http:3000");
		expect((await axe(container)).violations).toEqual([]);
	});
});

describe("the web address form on a phone", () => {
	it("keeps its app mounted while a new address is being written", async () => {
		const user = userEvent.setup();
		const { Kept, held } = keptApp();
		renderBlock("running", Kept);
		await user.click(
			await screen.findByRole("button", { name: "Add web address" }),
		);
		expect(held()).toBe(false);
		await user.type(screen.getByLabelText("Name"), "dev");
		expect(held()).toBe(true);
		await user.click(screen.getByRole("button", { name: "Cancel" }));
		expect(held()).toBe(false);
	});
});
