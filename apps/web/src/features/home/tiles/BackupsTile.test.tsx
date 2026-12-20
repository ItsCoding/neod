import type { BackupItemView, BackupsSummary } from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { backupsTile } from "./BackupsTile";

const state = vi.hoisted(() => ({
	features: ["settings.backups"] as string[] | undefined,
	summary: vi.fn(),
	list: vi.fn(),
}));

vi.mock("@/lib/features", () => ({ useFeatures: () => state.features }));
vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		backups: {
			items: { summary: { query: state.summary }, list: { query: state.list } },
		},
	},
}));
vi.mock("@/components/shell/nav", () => ({
	NavLink: ({
		href,
		children,
		className,
	}: {
		href: string;
		children?: ReactNode;
		className?: string;
	}) => (
		<a href={href} className={className}>
			{children}
		</a>
	),
}));

const NOW = Date.now();
const summary = (over: Partial<BackupsSummary> = {}): BackupsSummary => ({
	counts: {
		protected: 3,
		incomplete: 0,
		overdue: 0,
		failed: 0,
		never: 0,
		off: 0,
		signin: 0,
	},
	running: 0,
	nextRun: { at: NOW + 3 * 3_600_000, itemCount: 4 },
	repository: {
		state: "ready",
		share: "nas",
		folder: "neo",
		bytes: null,
		snapshots: null,
		lastCheckAt: null,
		lastCheckOk: null,
	},
	lastFailure: null,
	lastSuccess: { itemId: "vm-2", name: "db", at: NOW - 3_600_000, bytes: 5 },
	...over,
});
const item = (id: string, s: BackupItemView["state"]) =>
	({ id, name: id, state: s }) as BackupItemView;

function show(size: "1x1" | "2x1" | "2x2") {
	const Tile = backupsTile.component;
	return render(
		<QueryClientProvider
			client={
				new QueryClient({ defaultOptions: { queries: { retry: false } } })
			}
		>
			<Tile size={size} config={undefined} editing={false} />
		</QueryClientProvider>,
	);
}
const hrefs = () =>
	screen.getAllByRole("link").map((l) => l.getAttribute("href"));

beforeEach(() => {
	state.features = ["settings.backups"];
	state.summary.mockReset();
	state.list.mockReset().mockResolvedValue([]);
});

describe("the Backups tile on the items summary", () => {
	it("says all protected, with Next going to Settings", async () => {
		state.summary.mockResolvedValue(summary());
		show("1x1");
		expect(await screen.findByText("protected")).toBeTruthy();
		expect(screen.getByText(/Next: in 3 hours/)).toBeTruthy();
		expect(hrefs()).toContain("/backups/settings");
	});

	it("shows the five states with a link each on a wide tile, and Last and Last failure go to their items", async () => {
		state.summary.mockResolvedValue(
			summary({
				counts: {
					protected: 3,
					incomplete: 0,
					overdue: 1,
					failed: 1,
					never: 2,
					off: 1,
					signin: 0,
				},
				lastFailure: {
					itemId: "vm-9",
					name: "web",
					at: NOW - 60_000,
					error: "no space",
				},
			}),
		);
		state.list.mockResolvedValue([
			item("vm-9", "failed"),
			item("stack-o", "overdue"),
			item("a", "never"),
			item("b", "never"),
			item("c", "off"),
		]);
		show("2x2");
		expect(await screen.findByText("1 failed")).toBeTruthy();
		const links = hrefs();
		expect(links).toContain("/backups/item/vm-9"); // failed: the item
		expect(links).toContain("/backups/item/stack-o"); // overdue: the one item
		expect(links).toContain("/backups?filter=never"); // never: two items
		expect(links).toContain("/backups/item/c"); // off: the one item
		expect(links).toContain("/backups/item/vm-2"); // Last
		expect(links).toContain("/backups/settings"); // Next
		expect(screen.getByText(/Last failure: web/).textContent).toContain(
			"no space",
		);
		for (const word of ["Protected", "Overdue", "Failed", "Never", "Off"])
			expect(screen.getByText(word)).toBeTruthy();
	});

	it("headlines the worst state: a failure over a never", async () => {
		state.summary.mockResolvedValue(
			summary({
				counts: {
					protected: 0,
					incomplete: 0,
					overdue: 0,
					failed: 2,
					never: 5,
					off: 0,
					signin: 0,
				},
			}),
		);
		show("1x1");
		expect(await screen.findByText("failed")).toBeTruthy();
		expect(screen.queryByText("never backed up")).toBeNull();
	});

	it("offers to set backups up while nothing is backed up", async () => {
		state.summary.mockResolvedValue(
			summary({
				counts: {
					protected: 0,
					incomplete: 0,
					overdue: 0,
					failed: 0,
					never: 0,
					off: 0,
					signin: 0,
				},
			}),
		);
		show("1x1");
		expect(await screen.findByText("Nothing is backed up yet.")).toBeTruthy();
		expect(hrefs()).toEqual(["/backups"]);
	});

	it("does not call the host protected when the summary cannot be read", async () => {
		state.summary.mockRejectedValue(new Error("boom"));
		show("1x1");
		expect(
			await screen.findByText("The backups could not be read."),
		).toBeTruthy();
		expect(screen.queryByText("protected")).toBeNull();
	});
});
