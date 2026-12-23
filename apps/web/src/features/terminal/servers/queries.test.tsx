import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";
import { useServerColours } from "./queries";

const targets = vi.hoisted(() => vi.fn());
vi.mock("@/lib/trpc", () => ({
	trpcClient: { terminal: { targets: { list: { query: targets } } } },
}));

const session = (target: string) => ({ target }) as never;

describe("the colour of a tab", () => {
	it("is a saved server's only, whatever else the targets carry", async () => {
		targets.mockResolvedValue([
			{ id: "host", label: "This host", kind: "host", colour: "teal" },
			{ id: "dev", label: "dev", kind: "vm", colour: "#a1b2c3" },
			{ id: "srv-00000001", label: "web-02", kind: "server", colour: "red" },
		]);
		const client = new QueryClient();
		const wrapper = ({ children }: { children: ReactNode }) => (
			<QueryClientProvider client={client}>{children}</QueryClientProvider>
		);
		const { result } = renderHook(
			() => useServerColours([session("srv-00000001")]),
			{ wrapper },
		);
		await waitFor(() => expect(result.current("srv-00000001")).toBe("red"));
		expect(result.current("host")).toBeUndefined();
		expect(result.current("dev")).toBeUndefined();
	});
});
