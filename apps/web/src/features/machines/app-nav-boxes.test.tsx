import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	render,
	renderHook,
	screen,
	waitFor,
	within,
} from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
	LOCAL,
	SECOND,
} from "@/features/settings/boxes/hardware/test-fixtures";
import { machinesNav } from "./app-nav";
import { CAPACITY, DEBIAN, HAOS, machine, WIN11 } from "./test-fixtures";

// The sidebar of the Machines window with a second box: "Free on each box" (the box's chip, free memory, free disk; an offline box
// says so instead of old numbers), and the machines of a box that is away.

const mocks = vi.hoisted(() => ({
	list: vi.fn(),
	capacity: vi.fn(),
	features: vi.fn(),
	boxes: vi.fn(),
}));

vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		machines: {
			list: { query: mocks.list },
			watch: { subscribe: () => ({ unsubscribe: () => {} }) },
			capacity: { query: mocks.capacity },
		},
		features: { list: { query: mocks.features } },
		boxes: {
			list: { query: mocks.boxes },
			watch: { subscribe: () => ({ unsubscribe: () => {} }) },
		},
	},
}));

function wrapper({ children }: { children: ReactNode }) {
	const queryClient = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	return (
		<QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
	);
}

function useSidebar() {
	const use = machinesNav.useSidebar;
	if (!use) throw new Error("the Machines nav has no sidebar sections");
	return use();
}

// box 2 has less room than this box
const TWO = { ...CAPACITY, memoryMiB: 16384, assignedMemoryMiB: 4096 };

beforeEach(() => {
	mocks.list
		.mockReset()
		.mockResolvedValue([
			machine({ ...DEBIAN, box: "local" }),
			machine({ ...WIN11, box: SECOND.id }),
			machine({ ...HAOS, box: SECOND.id }),
		]);
	mocks.capacity
		.mockReset()
		.mockImplementation(async (input?: { box?: string }) =>
			input?.box === SECOND.id ? TWO : CAPACITY,
		);
	mocks.features.mockReset().mockResolvedValue(["machines", "settings"]);
	mocks.boxes.mockReset().mockResolvedValue([LOCAL, SECOND]);
});

const section = (sections: ReturnType<typeof useSidebar>, id: string) =>
	sections.find((s) => s.id === id);

describe("the Machines sidebar with two boxes", () => {
	it("shows 'Free on each box' in place of the host capacity: a chip, free memory and free disk of each box", async () => {
		const { result } = renderHook(useSidebar, { wrapper });
		await waitFor(() =>
			expect(section(result.current, "capacity")?.title).toBe(
				"Free on each box",
			),
		);
		render(<>{section(result.current, "capacity")?.footer}</>);
		await waitFor(() =>
			expect(screen.getAllByText(/ memory · /)).toHaveLength(2),
		);
		const rows = screen.getAllByText(/ memory · /);
		// this box: 32768 - 24576 = 8 GiB unassigned; box 2: 16384 - 4096 = 12 GiB
		expect(rows[0]?.textContent).toMatch(/^8\.6 GB memory · 519 GB disk$/);
		expect(rows[1]?.textContent).toMatch(/^13 GB memory · 519 GB disk$/);
		expect(screen.getByText("neo-host")).toBeTruthy();
		expect(screen.getByText("box-2")).toBeTruthy();
		expect(screen.queryByText("Host capacity")).toBeNull();
	});

	it("an offline box says so and shows no numbers, not even old ones", async () => {
		mocks.boxes.mockResolvedValue([
			LOCAL,
			{ ...SECOND, link: "offline", since: Date.now() - 36e5 },
		]);
		const { result } = renderHook(useSidebar, { wrapper });
		await waitFor(() =>
			expect(section(result.current, "capacity")?.title).toBe(
				"Free on each box",
			),
		);
		render(<>{section(result.current, "capacity")?.footer}</>);
		await waitFor(() =>
			expect(screen.getAllByText(/ memory · /)).toHaveLength(1),
		);
		expect(screen.getByText("offline")).toBeTruthy();
		expect(screen.getByText("Not known while it is away")).toBeTruthy();
		// the offline box was never asked
		expect(mocks.capacity).not.toHaveBeenCalledWith({ box: SECOND.id });
	});

	it("a machine of an offline box has a grey dot and says offline, not the state it had", async () => {
		mocks.boxes.mockResolvedValue([
			LOCAL,
			{ ...SECOND, link: "offline", since: Date.now() - 36e5 },
		]);
		mocks.list.mockResolvedValue([
			machine({ ...DEBIAN, box: "local", state: "stopped" }),
			machine({ ...WIN11, box: SECOND.id, state: "running", offline: true }),
		]);
		const { result } = renderHook(useSidebar, { wrapper });
		await waitFor(() =>
			expect(section(result.current, "machines")?.items).toHaveLength(2),
		);
		await waitFor(() =>
			expect(section(result.current, "machines")?.items[1]?.sub).toMatch(
				/offline/,
			),
		);
		const items = section(result.current, "machines")?.items ?? [];
		// it sorts after the one that is there, although it says "running"
		expect(items.map((i) => i.id)).toEqual([
			`vm:${DEBIAN.name}`,
			`vm:${WIN11.name}`,
		]);
		expect(items[1]?.dot).toBe("neutral");
		expect(items[1]?.sub).toBe(`box-2 · offline · ${WIN11.os.label}`);
	});

	it("with one box the sidebar stays as it was: the host capacity", async () => {
		mocks.boxes.mockResolvedValue([LOCAL]);
		const { result } = renderHook(useSidebar, { wrapper });
		await waitFor(() =>
			expect(section(result.current, "capacity")?.title).toBe("Host capacity"),
		);
		await waitFor(() => expect(mocks.boxes).toHaveBeenCalled());
		expect(section(result.current, "capacity")?.title).toBe("Host capacity");
		render(<>{section(result.current, "capacity")?.footer}</>);
		expect(
			within(document.body).getByText("Room for one more medium machine"),
		).toBeTruthy();
	});
});
