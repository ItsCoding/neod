import { describe, expect, it } from "vitest";
import {
	activeItemId,
	type SidebarSection,
	sidebarOpenByDefault,
} from "./sidebar-model";

const sections: SidebarSection[] = [
	{
		id: "roots",
		items: [
			{ id: "stacks", label: "Stacks", href: "/docker" },
			{ id: "containers", label: "Containers", href: "/docker/containers" },
		],
	},
	{
		id: "stacks",
		title: "Stacks",
		items: [
			{ id: "immich", label: "immich", href: "/docker/immich" },
			{ id: "blog", label: "blog", href: "/docker/blog" },
			{ id: "tunnel", label: "Cloudflare Tunnel", onSelect: () => {} },
		],
	},
];

describe("activeItemId", () => {
	it("picks the item with the longest href prefix", () => {
		expect(activeItemId(sections, "/docker/immich/logs")).toBe("immich");
		expect(activeItemId(sections, "/docker/containers")).toBe("containers");
		expect(activeItemId(sections, "/docker/containers/abc123/logs")).toBe(
			"containers",
		);
	});

	it("matches the root exactly or as a parent path", () => {
		expect(activeItemId(sections, "/docker")).toBe("stacks");
		expect(activeItemId(sections, "/docker/images")).toBe("stacks");
	});

	it("matches on whole path segments, not on characters", () => {
		expect(activeItemId(sections, "/docker/immich-2")).toBe("stacks");
		expect(activeItemId(sections, "/dockerx")).toBeNull();
	});

	it("is null when nothing matches or an item has no href", () => {
		expect(activeItemId(sections, "/settings")).toBeNull();
		expect(activeItemId([], "/docker")).toBeNull();
		expect(
			activeItemId(
				[{ id: "s", items: [{ id: "a", label: "A", onSelect: () => {} }] }],
				"/a",
			),
		).toBeNull();
	});

	it("ignores the query and the fragment", () => {
		expect(activeItemId(sections, "/docker/blog?x=1#top")).toBe("blog");
	});
});

describe("sidebarOpenByDefault", () => {
	it("is open in windows wider than 820 px", () => {
		expect(sidebarOpenByDefault(820)).toBe(false);
		expect(sidebarOpenByDefault(821)).toBe(true);
		expect(sidebarOpenByDefault(1400)).toBe(true);
		expect(sidebarOpenByDefault(600)).toBe(false);
	});
});

describe("activeItemId with children", () => {
	const nested: SidebarSection[] = [
		{
			id: "servers",
			items: [
				{
					id: "server",
					label: "Server",
					href: "/backups/server/a",
					children: [
						{ id: "one", label: "One", href: "/backups/item/one" },
						{ id: "two", label: "Two", href: "/backups/item/two" },
					],
				},
			],
		},
	];

	it("finds a child, and the parent when the path is the parent's", () => {
		expect(activeItemId(nested, "/backups/item/two/browse")).toBe("two");
		expect(activeItemId(nested, "/backups/server/a")).toBe("server");
		expect(activeItemId(nested, "/backups/item/three")).toBeNull();
	});

	it("a parent without an href never matches, its children still do", () => {
		const bare: SidebarSection[] = [
			{
				id: "s",
				items: [
					{
						id: "p",
						label: "P",
						onSelect: () => {},
						children: [{ id: "c", label: "C", href: "/x/c" }],
					},
				],
			},
		];
		expect(activeItemId(bare, "/x/c")).toBe("c");
	});
});
