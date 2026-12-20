import type { MachinesEvent } from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
	capacityChanged,
	capacityKey,
	machinesKey,
} from "@/features/machines/queries";
import { useWatchMachines } from "@/features/machines/useMachines";
import { CAPACITY, DEBIAN, HAOS, SEED_MACHINES } from "./test-fixtures";

const mocks = vi.hoisted(() => ({ watch: vi.fn() }));

vi.mock("@/lib/trpc", () => ({
	trpcClient: { machines: { watch: { subscribe: mocks.watch } } },
}));

describe("capacityChanged", () => {
	it("is true for a machine that appears or goes, or changes what it is assigned", () => {
		const upsert = (machine: typeof DEBIAN): MachinesEvent => ({
			kind: "upsert",
			machine,
		});
		expect(
			capacityChanged(SEED_MACHINES, upsert({ ...DEBIAN, name: "new-one" })),
		).toBe(true);
		expect(
			capacityChanged(SEED_MACHINES, upsert({ ...DEBIAN, vcpus: 8 })),
		).toBe(true);
		expect(
			capacityChanged(SEED_MACHINES, { kind: "remove", name: HAOS.name }),
		).toBe(true);
	});

	it("is false for a usage reading or a power change", () => {
		expect(
			capacityChanged(SEED_MACHINES, {
				kind: "upsert",
				machine: { ...DEBIAN, cpuPercent: 99, state: "paused" },
			}),
		).toBe(false);
		expect(
			capacityChanged(SEED_MACHINES, { kind: "remove", name: "unknown" }),
		).toBe(false);
	});
});

describe("machines.watch", () => {
	beforeEach(() => mocks.watch.mockReset());

	it("reads the capacity again when an event changes what is assigned", () => {
		let onData: (event: MachinesEvent) => void = () => {};
		mocks.watch.mockImplementation((...args: unknown[]) => {
			const handlers = args[1] as { onData: typeof onData } | undefined;
			if (handlers) onData = handlers.onData;
			return { unsubscribe: () => {} };
		});
		const queryClient = new QueryClient();
		queryClient.setQueryData(machinesKey, SEED_MACHINES);
		queryClient.setQueryData(capacityKey, CAPACITY);
		const wrapper = ({ children }: { children: ReactNode }) => (
			<QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
		);
		renderHook(() => useWatchMachines(), { wrapper });

		// a usage reading leaves the capacity alone
		act(() =>
			onData({ kind: "upsert", machine: { ...DEBIAN, cpuPercent: 80 } }),
		);
		expect(queryClient.getQueryState(capacityKey)?.isInvalidated).toBe(false);

		// a new machine marks it stale (invalidated), so the sidebar fetches it again without a reload
		act(() =>
			onData({ kind: "upsert", machine: { ...DEBIAN, name: "extra" } }),
		);
		expect(queryClient.getQueryState(capacityKey)?.isInvalidated).toBe(true);
	});
});
