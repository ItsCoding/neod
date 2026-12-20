import { INFRASTRUCTURE_HINT, type MachineTarget } from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ComponentProps } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ConfirmProvider } from "@/features/auth/ConfirmDialog";
import { publicHostname } from "@/features/docker/test-fixtures";
import { trpcError } from "@/test/errors";
import { mockViewport } from "@/test/media";
import { HostnameDialog } from "./HostnameDialog";

const mocks = vi.hoisted(() => ({
	tunnel: vi.fn(),
	providers: vi.fn(),
	add: vi.fn(),
	update: vi.fn(),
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
