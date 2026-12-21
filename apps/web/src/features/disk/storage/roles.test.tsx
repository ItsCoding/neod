import {
	EMPTY_STORAGE_LAYOUT,
	type NasMount,
	type StorageLayout,
} from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "@/components/ui/toast";
import { ConfirmProvider } from "@/features/auth/ConfirmDialog";
import { MountCard } from "./MountCard";

const api = vi.hoisted(() => ({
	auth: { confirm: { mutate: vi.fn() } },
	storage: {
		layout: { set: { mutate: vi.fn() } },
		mounts: { unmount: { mutate: vi.fn() } },
	},
}));
vi.mock("@/lib/trpc", () => ({ trpcClient: api }));

const LAYOUT: StorageLayout = {
	...EMPTY_STORAGE_LAYOUT,
	neoShare: "nas",
	homeShare: "private",
	labels: { nas: "Backups" },
	boxFolders: { local: "neo-host" },
};

const mount = (name: string): NasMount => ({
	spec: {
		name,
		server: "192.168.1.20",
		export: `/volume1/${name}`,
		version: "3",
		readOnly: false,
	},
	purposes: [],
	status: {
		name,
		state: "mounted",
		since: 0,
		message: null,
		freeBytes: 800e9,
		sizeBytes: 1000e9,
	},
});

function wrap(ui: ReactNode) {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
	});
	return render(
		<QueryClientProvider client={client}>
			<ToastProvider>
				<ConfirmProvider>{ui}</ConfirmProvider>
			</ToastProvider>
		</QueryClientProvider>,
	);
}

beforeEach(() => {
	api.storage.layout.set.mutate.mockReset();
	api.storage.layout.set.mutate.mockImplementation(async (next) => next);
	api.storage.mounts.unmount.mutate.mockReset();
});

describe("share role and display name", () => {
	it("shows the role of the share and its display name", async () => {
		wrap(<MountCard mount={mount("nas")} layout={LAYOUT} />);
		expect(await screen.findByText("neod's share")).toBeTruthy();
		expect(screen.getByText(/^Backups · nas · mounted at/)).toBeTruthy();
	});

	it("has no role or name without a layout, and no Name and role button", async () => {
		wrap(<MountCard mount={mount("nas")} />);
		await screen.findByText(/^nas · mounted at/);
		expect(screen.queryByText("neod's share")).toBeNull();
		expect(screen.queryByRole("button", { name: "Name and role" })).toBeNull();
	});

	it("moves the Home share to another share after a confirm, and sends the whole layout", async () => {
		const user = userEvent.setup();
		wrap(<MountCard mount={mount("movies")} layout={LAYOUT} />);
		await user.click(
			await screen.findByRole("button", { name: "Name and role" }),
		);
		await user.click(screen.getByRole("radio", { name: /^Home share/ }));
		await user.click(screen.getByRole("button", { name: "Save" }));
		const confirm = await screen.findByRole("dialog", {
			name: "Move the Home share to movies?",
		});
		expect(within(confirm).getByText(/private holds it now/)).toBeTruthy();
		expect(api.storage.layout.set.mutate).not.toHaveBeenCalled();
		await user.click(
			within(confirm).getByRole("button", { name: "Move the role" }),
		);
		await waitFor(() =>
			expect(api.storage.layout.set.mutate).toHaveBeenCalledWith({
				...LAYOUT,
				homeShare: "movies",
				neoShare: "nas",
			}),
		);
	});

	it("a share with no role that stays without one leaves the other shares' roles alone, with no confirm", async () => {
		const user = userEvent.setup();
		wrap(<MountCard mount={mount("movies")} layout={LAYOUT} />);
		await user.click(
			await screen.findByRole("button", { name: "Name and role" }),
		);
		await user.click(screen.getByRole("radio", { name: /^None/ }));
		await user.click(screen.getByRole("button", { name: "Save" }));
		await waitFor(() =>
			expect(api.storage.layout.set.mutate).toHaveBeenCalledTimes(1),
		);
		const sent = api.storage.layout.set.mutate.mock
			.calls[0]?.[0] as StorageLayout;
		expect(sent.neoShare).toBe("nas");
		expect(sent.homeShare).toBe("private");
	});

	it("refuses a display name over 40 characters: Save is off and nothing is sent", async () => {
		const user = userEvent.setup();
		wrap(<MountCard mount={mount("nas")} layout={LAYOUT} />);
		await user.click(
			await screen.findByRole("button", { name: "Name and role" }),
		);
		const name = screen.getByLabelText("Display name");
		await user.clear(name);
		await user.type(name, "x".repeat(41));
		expect(
			screen.getByText("Use up to 40 characters, no tabs or line breaks."),
		).toBeTruthy();
		expect(
			(screen.getByRole("button", { name: "Save" }) as HTMLButtonElement)
				.disabled,
		).toBe(true);
		expect(api.storage.layout.set.mutate).not.toHaveBeenCalled();
	});

	it("an empty display name is removed, so the mount name shows again", async () => {
		const user = userEvent.setup();
		wrap(<MountCard mount={mount("nas")} layout={LAYOUT} />);
		await user.click(
			await screen.findByRole("button", { name: "Name and role" }),
		);
		await user.clear(screen.getByLabelText("Display name"));
		await user.click(screen.getByRole("button", { name: "Save" }));
		await waitFor(() =>
			expect(api.storage.layout.set.mutate).toHaveBeenCalledTimes(1),
		);
		const sent = api.storage.layout.set.mutate.mock
			.calls[0]?.[0] as StorageLayout;
		expect(sent.labels).not.toHaveProperty("nas");
	});
});
