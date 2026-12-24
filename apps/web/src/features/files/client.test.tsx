import { FILE_PLACE_INFO_MAX } from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useFilesApi } from "./client";

const host = vi.hoisted(() => ({ placeInfo: vi.fn() }));

vi.mock("@/lib/trpc", () => ({
	trpcClient: { files: { placeInfo: { mutate: host.placeInfo } } },
}));
vi.mock("@/features/auth/ConfirmDialog", () => ({
	useRetryAfterConfirm:
		() =>
		<T,>(run: () => Promise<T>) =>
			run(),
}));

const wrapper = ({ children }: { children: ReactNode }) => (
	<QueryClientProvider client={new QueryClient()}>
		{children}
	</QueryClientProvider>
);
const api = () => renderHook(() => useFilesApi(), { wrapper }).result.current;
/** The paths of each call that was sent. */
const sent = (): string[][] =>
	host.placeInfo.mock.calls.map(([input]) => input.paths);

beforeEach(() => {
	host.placeInfo.mockReset();
	host.placeInfo.mockImplementation(async ({ paths }: { paths: string[] }) => ({
		items: paths.map((path) => ({ path, real: path, kind: "yours" })),
		users: [{ type: "stack", name: paths[0], path: paths[0] }],
		unchecked: false,
	}));
});

describe("placeInfo of very many paths", () => {
	it("asks in pieces the server takes, and puts the answers together", async () => {
		const paths = Array.from(
			{ length: 2 * FILE_PLACE_INFO_MAX + 1 },
			(_, i) => `/home/user/p/${i}`,
		);
		const answer = await api().placeInfo(paths);
		expect(sent().map((piece) => piece.length)).toEqual([
			FILE_PLACE_INFO_MAX,
			FILE_PLACE_INFO_MAX,
			1,
		]);
		expect(answer.items.map((item) => item.path)).toEqual(paths);
		expect(answer.users.map((user) => user.name)).toEqual([
			paths[0],
			paths[FILE_PLACE_INFO_MAX],
			paths[2 * FILE_PLACE_INFO_MAX],
		]);
		expect(answer.unchecked).toBe(false);
	});

	it("keeps each body below the server's limit for long names", async () => {
		const paths = Array.from(
			{ length: 600 },
			(_, i) => `/home/user/${i}/${"ü".repeat(1500)}`,
		);
		await api().placeInfo(paths);
		expect(sent().length).toBeGreaterThan(1);
		expect(sent().flat()).toEqual(paths);
		for (const piece of sent())
			expect(
				new TextEncoder().encode(JSON.stringify({ paths: piece })).length,
			).toBeLessThan(1024 * 1024);
	});

	it("says unchecked when one piece was", async () => {
		host.placeInfo.mockResolvedValueOnce({
			items: [],
			users: [],
			unchecked: true,
		});
		const paths = Array.from(
			{ length: FILE_PLACE_INFO_MAX + 1 },
			(_, i) => `/home/user/${i}`,
		);
		expect((await api().placeInfo(paths)).unchecked).toBe(true);
	});
});
