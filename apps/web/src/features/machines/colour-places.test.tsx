import type { Machine } from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, renderHook, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "@/components/ui/toast";
import { OwnersTable } from "@/features/activity/OwnersTable";
import { row } from "@/features/activity/test-fixtures";
import { WhoUsesWhat } from "@/features/activity/WhoUsesWhat";
import { ItemRow } from "@/features/backups/overview/ItemRow";
import { item } from "@/features/backups/test-fixtures";
import { machinesTile } from "@/features/home/tiles/MachinesTile";
import {
	LOCAL,
	SECOND,
} from "@/features/settings/boxes/hardware/test-fixtures";
import { JobsHistory } from "@/features/settings/system/JobsHistory";
import { machinesNav } from "./app-nav";
import { CAPACITY, machine } from "./test-fixtures";
import { useMachineColourByName } from "./useMachineColours";

// The places outside the Machines pages that name a machine: each draws its colour (its own, else its box's once there is
// something to tell apart), and nothing with one box and nothing picked.

const mocks = vi.hoisted(() => ({
	list: vi.fn(),
	boxes: vi.fn(),
	features: vi.fn(),
	jobs: vi.fn(),
	boxesWatch: vi.fn(),
}));

vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		machines: {
			list: { query: mocks.list },
			watch: { subscribe: () => ({ unsubscribe: () => {} }) },
			capacity: { query: async () => CAPACITY },
			originals: { query: async () => [] },
		},
		features: { list: { query: mocks.features } },
		boxes: {
			list: { query: mocks.boxes },
			watch: { subscribe: mocks.boxesWatch },
		},
		jobs: { list: { query: mocks.jobs } },
	},
}));
vi.mock("@/components/shell/nav", () => ({
	NavLink: ({ href, children }: { href: string; children?: ReactNode }) => (
		<a href={href}>{children}</a>
	),
	useGo: () => () => {},
}));

// web01 on the second box with no colour of its own, db01 here with its own
const WEB: Machine = machine({ name: "web01", id: "1", box: SECOND.id });
const DB: Machine = machine({ name: "db01", id: "2", color: "#a1b2c3" });
const PLAIN: Machine = machine({ name: "web01", id: "1" });

const wrapper = ({ children }: { children: ReactNode }) => (
	<QueryClientProvider
		client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
	>
		<ToastProvider>{children}</ToastProvider>
	</QueryClientProvider>
);

/** The dot's colour in dark mode in front of `name`'s text inside `root`. */
const dotIn = (root: Element | null | undefined) =>
	root
		?.querySelector<HTMLElement>(".bx-dot")
		?.style.getPropertyValue("--c-dark");

beforeEach(() => {
	mocks.features.mockReset().mockResolvedValue(["machines", "settings"]);
	mocks.boxes.mockReset().mockResolvedValue([LOCAL, SECOND]);
	mocks.list.mockReset().mockResolvedValue([WEB, DB]);
	mocks.jobs.mockReset().mockResolvedValue([]);
	mocks.boxesWatch.mockReset().mockReturnValue({ unsubscribe: () => {} });
});

describe("the colour of a machine by its name", () => {
	const hook = () =>
		renderHook(() => useMachineColourByName(), { wrapper }).result;

	it("is its own, else its box's, and reads the boxes without watching them", async () => {
		const result = hook();
		await waitFor(() => expect(result.current("web01")).toBe(SECOND.color));
		expect(result.current("db01")).toBe("#a1b2c3");
		expect(result.current("gone")).toBeUndefined();
		expect(mocks.boxesWatch).not.toHaveBeenCalled();
	});

	it("is nothing with one box and nothing picked", async () => {
		mocks.boxes.mockResolvedValue([LOCAL]);
		mocks.list.mockResolvedValue([PLAIN]);
		const result = hook();
		await waitFor(() => expect(mocks.list).toHaveBeenCalled());
		await waitFor(() => expect(mocks.boxes).toHaveBeenCalled());
		expect(result.current("web01")).toBeUndefined();
	});

	it("is nothing where machines are not offered, and nothing is read", async () => {
		mocks.features.mockResolvedValue(["settings"]);
		const result = hook();
		await waitFor(() => expect(mocks.features).toHaveBeenCalled());
		expect(result.current("db01")).toBeUndefined();
		expect(mocks.list).not.toHaveBeenCalled();
	});
});

describe("the places that name a machine", () => {
	it("Machines sidebar: a line beside each row", async () => {
		const { result } = renderHook(
			() =>
				(
					machinesNav.useSidebar as () => ReturnType<
						NonNullable<typeof machinesNav.useSidebar>
					>
				)(),
			{ wrapper },
		);
		await waitFor(() =>
			expect(result.current[0]?.items.map((i) => i.colour)).toEqual([
				"#a1b2c3",
				SECOND.color,
			]),
		);
	});

	it("Home: the rows of the Machines tile", async () => {
		const Tile = machinesTile.component;
		render(<Tile size="1x2" config={undefined} editing={false} />, { wrapper });
		await waitFor(() =>
			expect(
				screen.getByText("web01").closest("li")?.hasAttribute("data-colour"),
			).toBe(true),
		);
		expect(
			screen
				.getByText("db01")
				.closest("li")
				?.style.getPropertyValue("--c-dark"),
		).toBe("#a1b2c3");
	});

	it("Activity: a dot beside the name in the table and in who uses what", async () => {
		const rows = [
			row("vm", "db01", { cpuPct: 20 }),
			row("stack", "immich", { cpuPct: 10 }),
		];
		render(
			<>
				<div data-testid="table">
					<OwnersTable
						rows={rows.slice(0, 1)}
						series={[]}
						icon="monitor"
						noun="machine"
						breakdownHref={() => undefined}
						subOf={() => undefined}
						empty={null}
					/>
				</div>
				<WhoUsesWhat rows={rows} />
			</>,
			{ wrapper },
		);
		await waitFor(() =>
			expect(dotIn(screen.getByTestId("table"))).toBe("#a1b2c3"),
		);
		const ranked = screen.getByRole("list", { name: /Largest users/ });
		const [first, second] = [...ranked.querySelectorAll("li")];
		expect(dotIn(first)).toBe("#a1b2c3");
		expect(dotIn(second)).toBeUndefined();
	});

	it("Backups: a dot beside a machine's item, none beside a stack's", async () => {
		const gate = { blocker: null, noRepository: false };
		const none = () => {};
		render(
			<>
				<ItemRow
					item={item({ id: "machine-1", kind: "machine", name: "db01" })}
					gate={gate}
					onRun={none}
					onRestore={none}
					onTurnOn={none}
				/>
				<ItemRow
					item={item({ name: "web01" })}
					gate={gate}
					onRun={none}
					onRestore={none}
					onTurnOn={none}
				/>
			</>,
			{ wrapper },
		);
		await waitFor(() =>
			expect(dotIn(screen.getByText("db01").closest("a"))).toBe("#a1b2c3"),
		);
		// a stack that happens to have a machine's name is not that machine
		expect(dotIn(screen.getByText("web01").closest("a"))).toBeUndefined();
	});

	it("the job list: a dot beside the target of a job about a machine", async () => {
		const job = (id: string, kind: string, target: string) => ({
			id,
			kind,
			target,
			state: "succeeded",
			createdAt: 1,
		});
		mocks.jobs.mockResolvedValue([
			job("a", "vm.backup", "db01"),
			job("b", "stack.deploy", "web01"),
		]);
		render(<JobsHistory />, { wrapper });
		await waitFor(() =>
			expect(dotIn(screen.getAllByText("db01")[0]?.closest("td, .t12"))).toBe(
				"#a1b2c3",
			),
		);
		expect(
			dotIn(screen.getAllByText("web01")[0]?.closest("td, .t12")),
		).toBeUndefined();
	});

	it("the job list: also a job that names the machine by its backup folder or with a disk", async () => {
		const id = "1a2b3c4d-0000-4000-8000-000000000000";
		mocks.list.mockResolvedValue([WEB, { ...DB, id }]);
		const targets = [
			["vm.backup.folder", "db01-1a2b3c4d"],
			["vm.backup.prune", "database-1a2b3c4d"],
			["disk.export", "db01 vda"],
		];
		mocks.jobs.mockResolvedValue(
			targets.map(([kind, target], i) => ({
				id: String(i),
				kind,
				target,
				state: "succeeded",
				createdAt: 1,
			})),
		);
		render(<JobsHistory />, { wrapper });
		await waitFor(() => {
			for (const [, target] of targets)
				expect(
					dotIn(screen.getAllByText(target as string)[0]?.closest("td, .t12")),
				).toBe("#a1b2c3");
		});
	});
});
