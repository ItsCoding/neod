import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "@/components/ui/toast";
import { DropListener } from "./DropListener";

const api = vi.hoisted(() => ({
	drop: { me: { mutate: vi.fn() }, watch: { subscribe: vi.fn() } },
}));
vi.mock("@/lib/trpc", () => ({ trpcClient: api }));

let emit: (event: unknown) => void = () => {};
const unsubscribe = vi.fn();

beforeEach(() => {
	vi.resetAllMocks();
	api.drop.me.mutate.mockResolvedValue({ id: "d1", name: "Mac" });
	api.drop.watch.subscribe.mockImplementation(
		(_input: unknown, handlers: { onData: (e: unknown) => void }) => {
			emit = handlers.onData;
			return { unsubscribe };
		},
	);
});

const sent = (over: Record<string, unknown> = {}) => ({
	type: "sendTo",
	from: { deviceId: "d2", name: "iPhone" },
	item: {
		id: "i1",
		kind: "file",
		name: "scan.pdf",
		size: 10,
		origin: { by: "owner", deviceId: "d2" },
		createdAt: 1,
		kept: false,
		expiresAt: null,
		...over,
	},
});

function mount() {
	const queryClient = new QueryClient();
	const invalidate = vi.spyOn(queryClient, "invalidateQueries");
	const view = render(
		<QueryClientProvider client={queryClient}>
			<ToastProvider>
				<DropListener />
			</ToastProvider>
		</QueryClientProvider>,
	);
	return { ...view, invalidate };
}

describe("DropListener", () => {
	it("registers this browser and shows who sent what, with Download for a file", async () => {
		mount();
		expect(api.drop.watch.subscribe).toHaveBeenCalledTimes(1);
		act(() => emit(sent()));
		expect(await screen.findByText("iPhone sent you scan.pdf")).toBeTruthy();
		expect(screen.getByRole("button", { name: "Download" })).toBeTruthy();
		expect(api.drop.me.mutate).toHaveBeenCalled();
	});

	it("offers Copy for a text", async () => {
		mount();
		act(() => emit(sent({ kind: "text", name: "a note", text: "hi" })));
		expect(await screen.findByText("iPhone sent you a note")).toBeTruthy();
		expect(screen.getByRole("button", { name: "Copy" })).toBeTruthy();
	});

	it("refreshes only what an event changes, never the registration of this device, and only a sendTo toasts", async () => {
		const { invalidate } = mount();
		act(() => emit({ type: "item.removed", id: "i1" }));
		expect(invalidate).toHaveBeenCalledWith({ queryKey: ["drop", "items"] });
		expect(invalidate).toHaveBeenCalledWith({ queryKey: ["drop", "usage"] });
		invalidate.mockClear();
		act(() => emit({ type: "devices" }));
		expect(invalidate).toHaveBeenCalledTimes(1);
		expect(invalidate).toHaveBeenCalledWith({ queryKey: ["drop", "devices"] });
		for (const [arg] of invalidate.mock.calls) {
			expect(arg).not.toEqual({ queryKey: ["drop"] });
			expect(arg).not.toEqual({ queryKey: ["drop-me"] });
		}
		expect(screen.queryByText(/sent you/)).toBeNull();
	});

	it("stops listening when it goes away", () => {
		const { unmount } = mount();
		unmount();
		expect(unsubscribe).toHaveBeenCalled();
	});
});
