import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";
import { useTargetColours } from "./queries";

const targets = vi.hoisted(() => vi.fn());
vi.mock("@/lib/trpc", () => ({
	trpcClient: { terminal: { targets: { list: { query: targets } } } },
}));

const session = (target: string) => ({ target }) as never;

describe("the colour of a tab", () => {
	it("is what the targets say, for every kind", async () => {
		targets.mockResolvedValue([
			{ id: "host", label: "This host", kind: "host", colour: "teal" },
			{ id: "dev", label: "dev", kind: "vm", colour: "#a1b2c3" },
			{ id: "srv-00000001", label: "web-02", kind: "server", colour: "red" },
		]);
		const client = new QueryClient();
		const wrapper = ({ children }: { children: ReactNode }) => (
			<QueryClientProvider client={client}>{children}</QueryClientProvider>
		);
		const { result } = renderHook(() => useTargetColours([session("host")]), {
			wrapper,
		});
		await waitFor(() => expect(result.current("srv-00000001")).toBe("red"));
		expect(result.current("host")).toBe("teal");
		expect(result.current("dev")).toBe("#a1b2c3");
		expect(result.current("gone")).toBeUndefined();
	});

	it("reads no targets while there is no session", () => {
		targets.mockClear();
		const client = new QueryClient();
		const wrapper = ({ children }: { children: ReactNode }) => (
			<QueryClientProvider client={client}>{children}</QueryClientProvider>
		);
		renderHook(() => useTargetColours([]), { wrapper });
		expect(targets).not.toHaveBeenCalled();
	});
});
