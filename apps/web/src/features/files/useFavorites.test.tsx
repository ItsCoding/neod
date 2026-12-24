import type { FilesHome } from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "@/components/ui/toast";
import { ConfirmProvider } from "@/features/auth/ConfirmDialog";
import { homeKey } from "./client";
import { useFavorites } from "./favorites";

const api = vi.hoisted(() => ({ change: vi.fn() }));

vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		auth: { confirm: { mutate: vi.fn() } },
		totp: { status: { query: vi.fn() } },
		files: { favorites: { change: { mutate: api.change } } },
	},
}));

const list = [
	{ path: "/home/user", label: "Home" },
	{ path: "/home/user/a", label: "a" },
	{ path: "/home/user/b", label: "b" },
];

beforeEach(() => {
	vi.clearAllMocks();
	api.change.mockResolvedValue({ ok: true });
});

function setup() {
	const client = new QueryClient();
	client.setQueryData(homeKey, {
		home: "/home/user",
		places: [],
		favorites: list,
	} as unknown as FilesHome);
	const { result } = renderHook(() => useFavorites(), {
		wrapper: ({ children }: { children: ReactNode }) => (
			<QueryClientProvider client={client}>
				<ToastProvider>
					<ConfirmProvider>{children}</ConfirmProvider>
				</ToastProvider>
			</QueryClientProvider>
		),
	});
	return result;
}
const sent = () => api.change.mock.calls.map(([change]) => change);

describe("useFavorites sends what was done", () => {
	it("a folder dropped or moved to a position names the folder it goes before, not a number", async () => {
		const favorites = setup();
		act(() => favorites.current.add(["/home/user/b"], 1));
		await waitFor(() =>
			expect(sent()).toEqual([
				{ op: "add", paths: ["/home/user/b"], before: "/home/user/a" },
			]),
		);
	});

	it("a step, and no step past the ends", async () => {
		const favorites = setup();
		act(() => {
			favorites.current.step("/home/user", -1);
			favorites.current.step("/home/user/b", 1);
			favorites.current.step("/home/user/b", -1);
		});
		await waitFor(() =>
			expect(sent()).toEqual([{ op: "step", path: "/home/user/b", by: -1 }]),
		);
	});
});
