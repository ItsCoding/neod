import type { ImageInfo, JobView } from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { PullDialog } from "@/features/docker/lists/PullDialog";
import { UpdateDialog } from "@/features/docker/lists/UpdateDialog";
import {
	badgeKey,
	maintenanceRefreshKeys,
	overviewKey,
	statusKey,
} from "./keys";

const mocks = vi.hoisted(() => ({
	update: vi.fn(),
	pull: vi.fn(),
	onData: null as null | ((view: unknown) => void),
}));

vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		docker: {
			images: {
				update: { mutate: mocks.update },
				pull: { mutate: mocks.pull },
			},
			registries: { list: { query: vi.fn().mockResolvedValue([]) } },
		},
		jobs: {
			watch: {
				subscribe: vi.fn(
					(_input: unknown, h: { onData: (view: unknown) => void }) => {
						mocks.onData = h.onData;
						return { unsubscribe: vi.fn() };
					},
				),
			},
			logTail: { subscribe: vi.fn(() => ({ unsubscribe: vi.fn() })) },
		},
	},
}));

// The finished dialog links to the stack: no router in this test.
vi.mock("@/components/shell/nav", () => ({
	NavLink: ({
		href,
		children,
	}: {
		href: string;
		children: React.ReactNode;
	}) => <a href={href}>{children}</a>,
}));

const image = {
	id: "sha256:aaa",
	repo: "example/app",
	tag: "1",
	usedBy: ["web"],
	update: { available: true, remoteDigest: "sha256:new" },
} as unknown as ImageInfo;

const job = (kind: string, state: string): JobView =>
	({
		id: "j1",
		kind,
		state,
		progress: null,
		message: "",
		steps: [],
		target: "example/app:1",
		createdAt: 1,
		updatedAt: 2,
		result: null,
	}) as unknown as JobView;

function setup(ui: React.ReactNode) {
	const client = new QueryClient();
	const spy = vi.spyOn(client, "invalidateQueries");
	render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>);
	return spy;
}

/** The keys the spy was asked to refetch. */
const asked = (spy: ReturnType<typeof setup>) =>
	spy.mock.calls.map((c) => JSON.stringify(c[0]?.queryKey));

describe("an image update or pull that ends refreshes Maintenance", () => {
	beforeEach(() => {
		mocks.update.mockReset().mockResolvedValue({ jobId: "j1" });
		mocks.pull.mockReset().mockResolvedValue({ jobId: "j1" });
		mocks.onData = null;
	});

	it("the update dialog: overview, status, badge and attention list are read again", async () => {
		const spy = setup(<UpdateDialog image={image} onClose={() => {}} />);
		await userEvent.click(
			screen.getByRole("button", { name: "Update and redeploy" }),
		);
		await waitFor(() => expect(mocks.onData).not.toBeNull());
		act(() => mocks.onData?.(job("image.update", "succeeded")));
		await waitFor(() => {
			const keys = asked(spy);
			for (const key of maintenanceRefreshKeys)
				expect(keys).toContain(JSON.stringify(key));
		});
	});

	it("the pull dialog does the same", async () => {
		const spy = setup(
			<PullDialog prefill="example/app:1" onClose={() => {}} />,
		);
		await userEvent.click(screen.getByRole("button", { name: "Pull" }));
		await waitFor(() => expect(mocks.onData).not.toBeNull());
		act(() => mocks.onData?.(job("image.pull", "succeeded")));
		await waitFor(() => {
			const keys = asked(spy);
			expect(keys).toContain(JSON.stringify(overviewKey));
			expect(keys).toContain(JSON.stringify(statusKey));
			expect(keys).toContain(JSON.stringify(badgeKey));
			expect(keys).toContain(JSON.stringify(["attention", "list"]));
		});
	});
});

describe("the refresh keys", () => {
	it("name the overview, status, badge, runs and attention queries", () => {
		expect(maintenanceRefreshKeys.map((k) => k.join("."))).toEqual([
			"maintenance.overview",
			"maintenance.status",
			"maintenance.badge",
			"maintenance.runs",
			"attention.list",
		]);
	});
});
