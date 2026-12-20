import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, renderHook, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { machinesNav } from "./app-nav";
import {
	CAPACITY,
	DEBIAN,
	HAOS,
	machine,
	SEED_MACHINES,
	WIN11,
} from "./test-fixtures";

const mocks = vi.hoisted(() => ({
	list: vi.fn(),
	watch: vi.fn(),
	capacity: vi.fn(),
}));

vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		machines: {
			list: { query: mocks.list },
			watch: { subscribe: mocks.watch },
			capacity: { query: mocks.capacity },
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

beforeEach(() => {
	mocks.list.mockReset().mockResolvedValue(SEED_MACHINES);
	mocks.capacity.mockReset().mockResolvedValue(CAPACITY);
	mocks.watch.mockReset().mockImplementation(() => ({ unsubscribe: () => {} }));
});

describe("machinesNav", () => {
	it("is a native app with the two root sections", () => {
		expect(machinesNav.native).toBe(true);
		expect(machinesNav.roots.map((r) => [r.id, r.href])).toEqual([
			["machines", "/machines"],
			["library", "/machines/library"],
		]);
	});

	it("lists every machine in the sidebar with a state dot and its OS and IP address", async () => {
		const { result } = renderHook(useSidebar, { wrapper });
		await waitFor(() => {
			expect(
				result.current.find((s) => s.id === "machines")?.items,
			).toHaveLength(3);
		});
		const section = result.current.find((s) => s.id === "machines");
		expect(section?.title).toBe("All machines");
		expect(section?.action).toEqual({
			label: "New machine",
			icon: "plus",
			href: "/machines/new",
		});
		expect(section?.items).toEqual([
			{
				id: `vm:${DEBIAN.name}`,
				label: "dev-debian-01",
				href: "/machines/dev-debian-01",
				icon: "monitor",
				dot: "running",
				sub: "Debian 13 · 10.0.0.41",
			},
			{
				id: `vm:${WIN11.name}`,
				label: "win11-desktop",
				href: "/machines/win11-desktop",
				icon: "monitor",
				dot: "running",
				sub: "Windows 11 Pro · 10.0.0.42",
			},
			{
				id: `vm:${HAOS.name}`,
				label: "haos",
				href: "/machines/haos",
				icon: "monitor",
				dot: "stopped",
				sub: "Home Assistant OS",
			},
		]);
	});

	it("shows a machine's title and keeps running machines first, each group by name", async () => {
		mocks.list.mockResolvedValue([
			machine({ name: "zeta", state: "stopped" }),
			machine({ name: "beta", title: "Build box", state: "paused" }),
			machine({ name: "alpha", state: "running", ip: "10.0.0.9" }),
		]);
		const { result } = renderHook(useSidebar, { wrapper });
		await waitFor(() => {
			expect(
				result.current.find((s) => s.id === "machines")?.items,
			).toHaveLength(3);
		});
		const items = result.current.find((s) => s.id === "machines")?.items ?? [];
		expect(items.map((i) => i.label)).toEqual(["alpha", "Build box", "zeta"]);
		// the link goes by the machine's name, not its title
		expect(items[1]?.href).toBe("/machines/beta");
		expect(items[1]?.dot).toBe("warn");
	});

	it("ends with the host capacity: threads, memory and how much room is left", async () => {
		const { result } = renderHook(useSidebar, { wrapper });
		await waitFor(() => {
			expect(result.current.some((s) => s.id === "capacity")).toBe(true);
		});
		const section = result.current.find((s) => s.id === "capacity");
		expect(section?.title).toBe("Host capacity");
		render(section?.footer);
		expect(screen.getByText("12 / 12")).toBeTruthy();
		expect(screen.getByText("26 GB / 34 GB")).toBeTruthy();
		expect(screen.getByText("Room for one more medium machine")).toBeTruthy();
	});

	it("has no capacity section until the host numbers have arrived", async () => {
		mocks.capacity.mockReturnValue(new Promise(() => {}));
		const { result } = renderHook(useSidebar, { wrapper });
		await waitFor(() => {
			expect(
				result.current.find((s) => s.id === "machines")?.items,
			).toHaveLength(3);
		});
		expect(result.current.some((s) => s.id === "capacity")).toBe(false);
	});
});
