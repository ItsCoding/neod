import type { ServerView } from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { backupsNav } from "./app-nav";
import { item } from "./test-fixtures";

const api = vi.hoisted(() => ({
	backups: {
		items: { list: { query: vi.fn() } },
		servers: { list: { query: vi.fn() } },
	},
}));
vi.mock("@/lib/trpc", () => ({ trpcClient: api }));

const SERVER = (over: Partial<ServerView> = {}): ServerView => ({
	id: "srv-0123456789ab",
	name: "Home server",
	address: "home.example.org",
	port: 22,
	user: "backup",
	hostKey: null,
	system: null,
	rights: null,
	lastTest: { at: 1, ok: true, error: null },
	items: [],
	scan: null,
	...over,
});

const wrapper = ({ children }: { children: ReactNode }) => (
	<QueryClientProvider
		client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
	>
		{children}
	</QueryClientProvider>
);

function useSidebar() {
	const use = backupsNav.useSidebar;
	if (!use) throw new Error("no sidebar");
	return use();
}

const serversSection = (sections: ReturnType<typeof useSidebar>) =>
	sections.find((s) => s.id === "servers");

beforeEach(() => {
	api.backups.items.list.query.mockReset();
	api.backups.servers.list.query.mockReset();
});

describe("the Backups sidebar: other servers", () => {
	it("a server is a row of its own with its items indented below it, then 'Add a server'", async () => {
		api.backups.servers.list.query.mockResolvedValue({
			servers: [
				SERVER(),
				SERVER({ id: "srv-aaaaaaaaaaaa", name: "Empty box" }),
			],
			localRsync: true,
			keyAvailable: true,
		});
		api.backups.items.list.query.mockResolvedValue([
			item({
				id: "i1",
				kind: "server-folders",
				name: "Home server › Folders",
				group: "server:srv-0123456789ab",
				state: "protected",
			}),
			item({
				id: "i2",
				kind: "server-project",
				name: "Home server › blog",
				group: "server:srv-0123456789ab",
				state: "failed",
			}),
			item({ id: "s1", name: "immich", group: "stacks" }),
		]);
		const { result } = renderHook(useSidebar, { wrapper });
		await waitFor(() =>
			expect(serversSection(result.current)?.items.length).toBe(3),
		);
		const rows = serversSection(result.current)?.items ?? [];
		expect(rows.map((r) => r.label)).toEqual([
			"Home server",
			"Empty box",
			"Add a server",
		]);
		const home = rows[0];
		expect(home).toMatchObject({
			id: "server:srv-0123456789ab",
			href: "/backups/server/srv-0123456789ab",
			icon: "server",
			// the worst of its items
			dot: "error",
		});
		expect(home?.children?.map((c) => [c.label, c.href, c.dot])).toEqual([
			["Folders", "/backups/item/i1", "running"],
			["blog", "/backups/item/i2", "error"],
		]);
		// no items, no problem: quiet, and no children
		expect(rows[1]).toMatchObject({ dot: "neutral" });
		expect(rows[1]?.children ?? []).toEqual([]);
		// the other groups are as they were
		expect(
			result.current.find((s) => s.id === "stacks")?.items[0]?.children,
		).toBeUndefined();
	});

	it("a server whose connection failed shows an error dot, even with healthy items", async () => {
		api.backups.servers.list.query.mockResolvedValue({
			servers: [SERVER({ lastTest: { at: 1, ok: false, error: "refused" } })],
			localRsync: true,
			keyAvailable: true,
		});
		api.backups.items.list.query.mockResolvedValue([
			item({
				id: "i1",
				kind: "server-folders",
				name: "Home server › Folders",
				group: "server:srv-0123456789ab",
			}),
		]);
		const { result } = renderHook(useSidebar, { wrapper });
		await waitFor(() =>
			expect(serversSection(result.current)?.items[0]?.dot).toBe("error"),
		);
	});

	it("items of a server that was removed stay as plain rows with their whole name", async () => {
		api.backups.servers.list.query.mockResolvedValue({
			servers: [],
			localRsync: true,
			keyAvailable: true,
		});
		api.backups.items.list.query.mockResolvedValue([
			item({
				id: "i1",
				kind: "server-folders",
				name: "Gone › Folders",
				group: "server:srv-ffffffffffff",
				state: "off",
			}),
		]);
		const { result } = renderHook(useSidebar, { wrapper });
		await waitFor(() =>
			expect(serversSection(result.current)?.items.length).toBe(2),
		);
		const rows = serversSection(result.current)?.items ?? [];
		expect(rows[0]).toMatchObject({
			label: "Gone › Folders",
			href: "/backups/item/i1",
		});
		expect(rows[0]?.children).toBeUndefined();
	});

	it("the items still show while the servers are not known (plain rows), and nothing is lost when the servers cannot be read", async () => {
		api.backups.servers.list.query.mockRejectedValue(new Error("unavailable"));
		api.backups.items.list.query.mockResolvedValue([
			item({
				id: "i1",
				kind: "server-folders",
				name: "Home server › Folders",
				group: "server:srv-0123456789ab",
			}),
		]);
		const { result } = renderHook(useSidebar, { wrapper });
		await waitFor(() =>
			expect(serversSection(result.current)?.items.map((r) => r.label)).toEqual(
				["Home server › Folders", "Add a server"],
			),
		);
	});
});
