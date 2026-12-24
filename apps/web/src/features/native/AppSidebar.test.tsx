import { fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { AppSidebar } from "./AppSidebar";
import type { SidebarSection } from "./sidebar-model";

function sections(onSelect = vi.fn()): SidebarSection[] {
	return [
		{
			id: "roots",
			items: [
				{
					id: "stacks",
					label: "Stacks",
					href: "/docker",
					icon: "layers",
					count: 7,
				},
				{
					id: "containers",
					label: "Containers",
					href: "/docker/containers",
					icon: "container",
				},
			],
		},
		{
			id: "stacks",
			title: "Stacks",
			action: { label: "New stack", icon: "plus", href: "/docker/new" },
			items: [
				{
					id: "immich",
					label: "immich",
					href: "/docker/immich",
					dot: "running",
				},
				{
					id: "tracker",
					label: "tracker",
					href: "/docker/tracker",
					dot: "error",
					sub: "crash looping",
				},
				{ id: "tunnel", label: "Cloudflare Tunnel", onSelect },
			],
			footer: <p>7 stacks</p>,
		},
	];
}

const renderSidebar = (
	pathname = "/docker/immich/logs",
	over: Partial<{ onNavigate: (href: string) => void }> = {},
	secs = sections(),
) => {
	const onNavigate = over.onNavigate ?? vi.fn();
	render(
		<AppSidebar
			app="docker"
			sections={secs}
			pathname={pathname}
			onNavigate={onNavigate}
		/>,
	);
	return onNavigate;
};

describe("AppSidebar", () => {
	it("keeps the header of a section that is loading and shows skeleton rows for its items", () => {
		renderSidebar("/docker", {}, [
			{ id: "stacks", title: "All stacks", loading: true, items: [] },
		]);
		const nav = screen.getByRole("navigation", { name: "Docker sections" });
		expect(within(nav).getByRole("group", { name: "All stacks" })).toBeTruthy();
		expect(within(nav).getByRole("status").textContent).toBe("Loading");
		expect(nav.querySelectorAll(".nv-sk")).toHaveLength(3);
		expect(within(nav).queryByRole("link")).toBeNull();
	});

	it("says in a muted line that a loaded, empty section has nothing in it", () => {
		renderSidebar("/docker", {}, [
			{
				id: "stacks",
				title: "All stacks",
				items: [],
				empty: "No stacks yet",
			},
		]);
		const nav = screen.getByRole("navigation", { name: "Docker sections" });
		expect(within(nav).getByRole("group", { name: "All stacks" })).toBeTruthy();
		expect(within(nav).getByText("No stacks yet")).toBeTruthy();
		expect(nav.querySelector(".nv-sk")).toBeNull();
	});

	it("shows the items, not the empty line, once a section has some", () => {
		renderSidebar("/docker", {}, [
			{
				id: "stacks",
				title: "All stacks",
				empty: "No stacks yet",
				items: [
					{ id: "a", label: "immich", href: "/docker/immich", icon: "layers" },
				],
			},
		]);
		expect(screen.queryByText("No stacks yet")).toBeNull();
		expect(screen.getByRole("link", { name: /immich/ })).toBeTruthy();
	});

	it("draws the icon before the label and the state dot after it", () => {
		renderSidebar("/docker", {}, [
			{
				id: "stacks",
				title: "All stacks",
				items: [
					{
						id: "a",
						label: "immich",
						href: "/docker/immich",
						icon: "layers",
						dot: "running",
					},
				],
			},
		]);
		const row = screen.getByRole("link", { name: /immich/ });
		const kids = [...row.children].map((c) => c.className);
		expect(kids[0]).toBe("nv-l");
		expect(kids[1]).toBe("nv-t");
		expect(kids[2]).toContain("dot-running");
		expect(row.querySelector(".nv-l .i")).not.toBeNull();
	});

	it("is a navigation landmark named after the app", () => {
		renderSidebar();
		expect(
			screen.getByRole("navigation", { name: "Docker sections" }),
		).toBeTruthy();
	});

	it("shows the section titles, the items, their counts and the footer", () => {
		renderSidebar();
		const nav = screen.getByRole("navigation", { name: "Docker sections" });
		expect(within(nav).getByRole("group", { name: "Stacks" })).toBeTruthy();
		expect(
			within(nav).getByRole("link", { name: /^Stacks\s*7$/ }),
		).toBeTruthy();
		expect(within(nav).getByRole("link", { name: "Containers" })).toBeTruthy();
		expect(within(nav).getByRole("link", { name: /immich/ })).toBeTruthy();
		expect(within(nav).getByText("crash looping")).toBeTruthy();
		expect(within(nav).getByText("7 stacks")).toBeTruthy();
	});

	it("marks the active item with aria-current", () => {
		renderSidebar("/docker/immich/logs");
		const nav = screen.getByRole("navigation", { name: "Docker sections" });
		const current = nav.querySelectorAll("[aria-current='page']");
		expect(current).toHaveLength(1);
		expect(current[0]?.textContent).toContain("immich");
	});

	it("gives a state dot a text alternative", () => {
		renderSidebar();
		expect(screen.getByRole("link", { name: /immich.*Running/ })).toBeTruthy();
		expect(screen.getByRole("link", { name: /tracker.*Error/ })).toBeTruthy();
	});

	it("a plain click on a link item calls onNavigate with its href and cancels the browser's navigation", async () => {
		const onNavigate = renderSidebar();
		const link = screen.getByRole("link", { name: "Containers" });
		let prevented = false;
		const last = (e: Event) => {
			prevented = e.defaultPrevented;
			e.preventDefault(); // keeps jsdom from "navigating"
		};
		document.addEventListener("click", last);
		await userEvent.click(link);
		document.removeEventListener("click", last);
		expect(onNavigate).toHaveBeenCalledWith("/docker/containers");
		expect(prevented).toBe(true);
	});

	it("a modified click is left to the browser", async () => {
		const onNavigate = renderSidebar();
		const link = screen.getByRole("link", { name: "Containers" });
		const keepJsdomHere = (e: Event) => e.preventDefault();
		document.addEventListener("click", keepJsdomHere);
		fireEvent.click(link, { ctrlKey: true });
		fireEvent.click(link, { metaKey: true });
		fireEvent.click(link, { shiftKey: true });
		document.removeEventListener("click", keepJsdomHere);
		expect(onNavigate).not.toHaveBeenCalled();
	});

	it("Enter on a focused link navigates", async () => {
		const onNavigate = renderSidebar();
		screen.getByRole("link", { name: "Containers" }).focus();
		await userEvent.keyboard("{Enter}");
		expect(onNavigate).toHaveBeenCalledWith("/docker/containers");
	});

	it("an item with onSelect is a button that calls it", async () => {
		const onSelect = vi.fn();
		const onNavigate = renderSidebar("/docker", {}, sections(onSelect));
		await userEvent.click(
			screen.getByRole("button", { name: "Cloudflare Tunnel" }),
		);
		expect(onSelect).toHaveBeenCalledTimes(1);
		expect(onNavigate).not.toHaveBeenCalled();
	});

	it("marks an entry that opens another app with a trailing icon that is not part of its name", () => {
		render(
			<AppSidebar
				app="settings"
				sections={[
					{
						id: "all",
						items: [
							{
								id: "backups",
								label: "Backups",
								href: "/backups",
								icon: "archive",
								trail: "arrow-up-right",
							},
							{
								id: "network",
								label: "Network",
								href: "/settings/network",
								icon: "network",
							},
						],
					},
				]}
				pathname="/settings/network"
				onNavigate={vi.fn()}
			/>,
		);
		const backups = screen.getByRole("link", { name: "Backups" });
		expect(backups.querySelector(".nv-trail svg")).toBeTruthy();
		expect(
			screen.getByRole("link", { name: "Network" }).querySelector(".nv-trail"),
		).toBeNull();
	});

	it("describes in words what the trailing icon means without changing the entry's name (G2 A2 M-4)", () => {
		render(
			<AppSidebar
				app="settings"
				sections={[
					{
						id: "all",
						items: [
							{
								id: "backups",
								label: "Backups",
								href: "/backups",
								icon: "archive",
								trail: "arrow-up-right",
								trailLabel: "Opens the Backups app",
							},
						],
					},
				]}
				pathname="/settings/network"
				onNavigate={vi.fn()}
			/>,
		);
		const backups = screen.getByRole("link", { name: "Backups" });
		const described = backups.getAttribute("aria-describedby");
		expect(described).toBeTruthy();
		expect(document.getElementById(described ?? "")?.textContent).toBe(
			"Opens the Backups app",
		);
	});

	it("the section action is a labelled button that goes to its href", async () => {
		const onNavigate = renderSidebar();
		await userEvent.click(screen.getByRole("link", { name: "New stack" }));
		expect(onNavigate).toHaveBeenCalledWith("/docker/new");
	});

	it("Up and Down move the focus between the items", async () => {
		renderSidebar();
		screen.getByRole("link", { name: "Stacks 7" }).focus();
		await userEvent.keyboard("{ArrowDown}");
		expect(document.activeElement).toBe(
			screen.getByRole("link", { name: "Containers" }),
		);
		await userEvent.keyboard("{ArrowDown}");
		expect(document.activeElement).toBe(
			screen.getByRole("link", { name: "New stack" }),
		);
		await userEvent.keyboard("{ArrowUp}{ArrowUp}");
		expect(document.activeElement).toBe(
			screen.getByRole("link", { name: "Stacks 7" }),
		);
		// no wrap past either end
		await userEvent.keyboard("{ArrowUp}");
		expect(document.activeElement).toBe(
			screen.getByRole("link", { name: "Stacks 7" }),
		);
	});
});

describe("AppSidebar rows with children", () => {
	const nested = (): SidebarSection[] => [
		{
			id: "servers",
			title: "Other servers",
			items: [
				{
					id: "server:a",
					label: "Home server",
					href: "/backups/server/a",
					icon: "server",
					dot: "warn",
					children: [
						{
							id: "item:a1",
							label: "Folders",
							href: "/backups/item/a1",
							icon: "folder",
							dot: "running",
						},
						{
							id: "item:a2",
							label: "blog",
							href: "/backups/item/a2",
							dot: "error",
						},
					],
				},
				{ id: "add", label: "Add a server", icon: "plus", onSelect: () => {} },
			],
		},
	];

	it("draws the children below their row, indented, as links of their own", () => {
		renderSidebar("/backups", {}, nested());
		const rows = screen.getAllByRole("link").map((a) => a.textContent?.trim());
		expect(rows[0]).toContain("Home server");
		expect(rows[1]).toContain("Folders");
		expect(rows[2]).toContain("blog");
		const folders = screen.getByRole("link", { name: /Folders/ });
		expect(folders.className).toContain("nv-c");
		expect(
			screen.getByRole("link", { name: /Home server/ }).className,
		).not.toContain("nv-c");
		// the children are a group named after their parent
		expect(screen.getByRole("group", { name: "Home server" })).toBeTruthy();
	});

	it("marks the child that is open, and not its parent", () => {
		renderSidebar("/backups/item/a2/browse", {}, nested());
		expect(
			screen.getByRole("link", { name: /blog/ }).getAttribute("aria-current"),
		).toBe("page");
		expect(
			screen
				.getByRole("link", { name: /Home server/ })
				.getAttribute("aria-current"),
		).toBeNull();
	});

	it("a child goes to its href and the arrows step through parent and children in order", async () => {
		const onNavigate = renderSidebar("/backups", {}, nested());
		screen.getByRole("link", { name: /Home server/ }).focus();
		await userEvent.keyboard("{ArrowDown}");
		expect(document.activeElement).toBe(
			screen.getByRole("link", { name: /Folders/ }),
		);
		await userEvent.keyboard("{ArrowDown}{ArrowDown}");
		expect(document.activeElement).toBe(
			screen.getByRole("button", { name: "Add a server" }),
		);
		await userEvent.click(screen.getByRole("link", { name: /blog/ }));
		expect(onNavigate).toHaveBeenCalledWith("/backups/item/a2");
	});
});

describe("AppSidebar colours", () => {
	it("draws a heading's dot and a row's line in their colours, and nothing without one", () => {
		renderSidebar("/", {}, [
			{
				id: "coloured",
				title: "web-01",
				colour: "#a1b2c3",
				items: [
					{ id: "a", label: "one", href: "/a", colour: "teal" },
					{ id: "b", label: "two", onSelect: vi.fn(), colour: "teal" },
				],
			},
			{
				id: "plain",
				title: "Other",
				items: [{ id: "c", label: "three", href: "/c" }],
			},
		]);
		const heading = screen.getByText("web-01").closest(".nv-h") as HTMLElement;
		const dot = heading.querySelector<HTMLElement>(".bx-dot");
		expect(dot?.style.getPropertyValue("--c-dark")).toBe("#a1b2c3");
		const link = screen.getByRole("link", { name: "one" });
		expect(link.style.getPropertyValue("--c-light")).toBe("#0d9488");
		expect(
			screen.getByRole("button", { name: "two" }).hasAttribute("data-colour"),
		).toBe(true);
		expect(
			screen.getByRole("link", { name: "three" }).hasAttribute("data-colour"),
		).toBe(false);
		const plain = screen.getByText("Other").closest(".nv-h") as HTMLElement;
		expect(plain.querySelector(".bx-dot")).toBeNull();
	});
});
