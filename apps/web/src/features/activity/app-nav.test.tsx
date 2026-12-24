import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { activityNav } from "./app-nav";
import { snapshot } from "./test-fixtures";

const mocks = vi.hoisted(() => ({
	features: vi.fn(),
	subscribe: vi.fn(),
}));

vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		features: { list: { query: mocks.features } },
		activity: { live: { subscribe: mocks.subscribe } },
	},
}));

type Handlers = { onData: (event: unknown) => void };
let live: Handlers | undefined;

function wrapper({ children }: { children: ReactNode }) {
	const queryClient = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	queryClient.setQueryData(["features"], FEATURES.current);
	return (
		<QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
	);
}
const FEATURES: { current: string[] } = { current: [] };

function useSidebar() {
	const use = activityNav.useSidebar;
	if (!use) throw new Error("the Activity nav has no sidebar sections");
	return use();
}

function useCounts() {
	const use = activityNav.useCounts;
	if (!use) throw new Error("the Activity nav has no counts");
	return use();
}

beforeEach(() => {
	live = undefined;
	FEATURES.current = ["home", "activity", "docker", "machines"];
	mocks.subscribe.mockReset().mockImplementation((_i: unknown, h: Handlers) => {
		live = h;
		return { unsubscribe: () => {} };
	});
});

const emit = () =>
	act(() => live?.onData({ kind: "snapshot", latest: snapshot() }));

describe("activityNav", () => {
	it("is a native app with the seven sections in the order of the tab strip; Network, Connectivity and Speed moved to the Network app", () => {
		expect(activityNav.native).toBe(true);
		expect(activityNav.roots.map((r) => [r.id, r.href])).toEqual([
			["overview", "/activity"],
			["processes", "/activity/processes"],
			["use", "/activity/use"],
			["hardware", "/activity/hardware"],
			["containers", "/activity/containers"],
			["vms", "/activity/vms"],
			["system", "/activity/system"],
		]);
	});

	it("counts the running containers and machines of the last round, and nothing before the first one", async () => {
		const { result } = renderHook(useCounts, { wrapper });
		expect(result.current).toEqual({});
		emit();
		expect(result.current).toEqual({ containers: 3, vms: 1 });
	});

	it("lists the stacks and the machines in the sidebar, each opening its breakdown screen", async () => {
		const { result } = renderHook(useSidebar, { wrapper });
		// before the first round the headers stay with skeleton rows (rule 7)
		expect(result.current.map((s) => [s.title, s.loading])).toEqual([
			["By stack", true],
			["By machine", true],
		]);
		emit();
		const stacks = result.current.find((s) => s.id === "by-stack");
		expect(stacks?.title).toBe("By stack");
		expect(stacks?.items.map((i) => [i.label, i.href])).toEqual([
			["media", "/activity/containers/media"],
			["web", "/activity/containers/web"],
		]);
		const machines = result.current.find((s) => s.id === "by-machine");
		expect(machines?.title).toBe("By machine");
		expect(machines?.items.map((i) => [i.label, i.href])).toEqual([
			["win11", "/activity/vms/win11"],
		]);
	});

	it("leaves out the list of a feature that is off", () => {
		FEATURES.current = ["home", "activity", "machines"];
		const { result } = renderHook(useSidebar, { wrapper });
		emit();
		expect(result.current.map((s) => s.id)).toEqual(["by-machine"]);
	});

	it("starts no subscription while the Activity feature is off", () => {
		FEATURES.current = ["home", "docker"];
		const { result } = renderHook(useSidebar, { wrapper });
		expect(result.current).toEqual([]);
		expect(mocks.subscribe).not.toHaveBeenCalled();
	});
});
