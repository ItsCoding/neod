import type { HomeLayout } from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	act,
	fireEvent,
	render,
	screen,
	waitFor,
	within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { ToastProvider } from "@/components/ui/toast";
import { mockViewport } from "@/test/media";
import { attentionKey } from "./attention";
import { HomePage } from "./HomePage";
import { homeLayoutKey } from "./layout-queries";

const mocks = vi.hoisted(() => ({
	get: vi.fn(),
	set: vi.fn(),
	reset: vi.fn(),
	features: vi.fn(),
	attention: vi.fn(),
}));

vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		host: {
			info: {
				query: () =>
					Promise.resolve({ hostname: "h", os: "Debian", timeZone: "UTC" }),
			},
		},
		features: { list: { query: mocks.features } },
		attention: {
			list: { query: mocks.attention },
			watch: { subscribe: () => ({ unsubscribe: () => {} }) },
		},
		metrics: {
			live: { subscribe: () => ({ unsubscribe: () => {} }) },
			history: { query: () => Promise.resolve([]) },
		},
		home: {
			layout: {
				get: { query: mocks.get },
				set: { mutate: mocks.set },
				reset: { mutate: mocks.reset },
			},
		},
		machines: {
			list: { query: () => Promise.resolve([]) },
			watch: { subscribe: () => ({ unsubscribe: () => {} }) },
		},
		disk: { filesystems: { query: () => Promise.resolve([]) } },
		netflows: { status: { query: () => Promise.resolve({ enabled: true }) } },
	},
}));

vi.mock("@/components/shell/nav", () => ({
	NavLink: ({
		href,
		children,
		...rest
	}: {
		href: string;
		children?: ReactNode;
	}) => (
		<a href={href} {...rest}>
			{children}
		</a>
	),
	useGo: () => vi.fn(),
	isPlainClick: () => true,
}));

const tile = (
	id: string,
	kind: string,
	x: number,
	y: number,
	size = "3x1",
) => ({ id, kind, x, y, size });

const STORED: HomeLayout = {
	version: 2,
	classes: {
		desktop: {
			placements: [
				tile("cpu", "cpu", 0, 0),
				tile("memory", "memory", 3, 0),
				tile("disks", "disks", 0, 1, "6x1"),
			],
		},
		phone: {
			placements: [
				tile("cpu", "cpu", 0, 0, "1x1"),
				tile("memory", "memory", 1, 0, "1x1"),
			],
		},
	} as never,
};

let client: QueryClient;

function renderHome() {
	client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	render(
		<QueryClientProvider client={client}>
			<ToastProvider>
				<HomePage />
			</ToastProvider>
		</QueryClientProvider>,
	);
}

const region = (name: string) => screen.getByRole("region", { name });
const dataOf = (name: string) => {
	const el = region(name);
	return {
		size: el.getAttribute("data-size"),
		left: el.style.left,
		top: el.style.top,
	};
};
const saved = (call: number) =>
	mocks.set.mock.calls[call]?.[0] as {
		widthClass: string;
		placements: { id: string; x: number; y: number; size: string }[];
	};

beforeEach(() => {
	for (const m of Object.values(mocks)) m.mockReset();
	mocks.get.mockResolvedValue(STORED);
	mocks.features.mockResolvedValue(["home"]);
	mocks.attention.mockResolvedValue([]);
	mocks.set.mockImplementation(
		async (input: { widthClass: string; placements: unknown[] }) => ({
			...STORED,
			classes: {
				...STORED.classes,
				[input.widthClass]: { placements: input.placements },
			},
		}),
	);
	mocks.reset.mockImplementation(async (input: { widthClass: string }) => {
		const { [input.widthClass as "desktop"]: _gone, ...rest } = STORED.classes;
		return { ...STORED, classes: rest };
	});
	mockViewport(true);
});

async function edit() {
	const user = userEvent.setup();
	renderHome();
	await screen.findByRole("region", { name: "Disks" });
	await user.click(screen.getByRole("button", { name: "Edit" }));
	await screen.findByRole("region", { name: "Edit Overview" });
	return user;
}

describe("the Needs attention tile's row", () => {
	const withAttention = (size: "row" | "6x1", beside = false) => {
		mocks.get.mockResolvedValue({
			version: 2,
			classes: {
				desktop: {
					placements: [
						{ id: "attention", kind: "attention", x: 0, y: 0, size },
						{
							id: "cpu",
							kind: "cpu",
							x: beside ? 6 : 0,
							y: beside ? 0 : 1,
							size: "3x1",
						},
					],
				},
			},
		});
	};

	it("is one line high while nothing is open and the tile is alone in its row", async () => {
		withAttention("row");
		renderHome();
		await screen.findByRole("region", { name: "CPU" });
		expect(region("Needs attention").style.height).toBe("44px");
		expect(region("CPU").style.top).toBe("56px");
	});

	it("keeps its row's height beside another tile", async () => {
		withAttention("6x1", true);
		renderHome();
		await screen.findByRole("region", { name: "CPU" });
		expect(region("Needs attention").style.height).toBe("152px");
	});

	it("keeps its row's height while something is open", async () => {
		withAttention("row");
		mocks.features.mockResolvedValue(["home", "machines"]);
		mocks.attention.mockResolvedValue([
			{
				id: "pool-below-reserve",
				level: "error",
				title: "Pool below reserve",
				detail: "4 GB free",
				href: "/machines",
			},
		]);
		renderHome();
		await screen.findByText("Pool below reserve");
		expect(region("Needs attention").style.height).toBe("152px");
		expect(region("CPU").style.top).toBe("164px");
	});
});

describe("dragging past a quiet Needs attention", () => {
	const store = (width: "row" | "6x1", under: [string, number, number][]) =>
		mocks.get.mockResolvedValue({
			version: 2,
			classes: {
				desktop: {
					placements: [
						{ id: "attention", kind: "attention", x: 0, y: 0, size: width },
						...under.map(([id, x, y]) => tile(id, id, x, y)),
					],
				},
			},
		});

	/** Edit mode, and a drag by the handle of `name`, on a grid of 12 columns of 88 px with 12 px between them. */
	async function drag(name: string, fromX: number, fromY: number) {
		mocks.features.mockResolvedValue(["home", "machines"]);
		renderHome();
		await screen.findByRole("region", { name });
		await userEvent.click(screen.getByRole("button", { name: "Edit" }));
		const grid = document.querySelector(".hm-grid") as HTMLElement;
		Object.defineProperty(grid, "clientWidth", { value: 1188 });
		grid.getBoundingClientRect = () => ({ left: 0, top: 0 }) as DOMRect;
		const handle = screen.getByRole("button", { name: `Move ${name}` });
		const at = (clientX: number, clientY: number) => ({
			pointerType: "mouse",
			button: 0,
			clientX,
			clientY,
		});
		fireEvent.pointerDown(handle, at(fromX, fromY));
		return {
			to: (x: number, y: number) => fireEvent.pointerMove(handle, at(x, y)),
			drop: (x: number, y: number) => fireEvent.pointerUp(handle, at(x, y)),
		};
	}

	it("takes a tile beside it over the whole height that row will have", async () => {
		store("6x1", [
			["cpu", 6, 0],
			["memory", 6, 1],
		]);
		// CPU stands beside the quiet tile; moved 40 px down it is still in that row, not on Memory under it
		const moving = await drag("CPU", 610, 10);
		moving.to(610, 50);
		moving.drop(610, 50);
		await act(async () => {});
		expect(region("CPU").style.top).toBe("0px");
		expect(region("Memory").style.top).toBe("164px");
	});

	it("measures against the rows as they are now, also when the first item arrives during the drag", async () => {
		store("row", [
			["cpu", 0, 1],
			["memory", 0, 2],
		]);
		const moving = await drag("CPU", 10, 66);
		moving.to(10, 68);
		act(
			() =>
				void client.setQueryData(attentionKey, [
					{
						id: "pool-below-reserve",
						level: "error",
						title: "Pool below reserve",
						detail: "4 GB free",
						href: "/machines",
					},
				]),
		);
		await screen.findByText("Pool below reserve");
		// the line grew to a whole row: 210 px is where CPU stands already, not the row under it
		moving.to(10, 220);
		moving.drop(10, 220);
		await waitFor(() => expect(region("CPU").style.top).toBe("164px"));
		expect(region("Memory").style.top).toBe("328px");
	});
});

describe("the Overview grid in edit mode", () => {
	it("shows the stored layout of the width class: the tiles it has, none it does not", async () => {
		renderHome();
		await screen.findByRole("region", { name: "Disks" });
		expect(screen.getByRole("region", { name: "CPU" })).toBeTruthy();
		expect(screen.getByRole("region", { name: "Memory" })).toBeTruthy();
		expect(screen.queryByRole("region", { name: "Network" })).toBeNull();
		expect(dataOf("Disks").size).toBe("6x1");
	});

	it("the arrow keys on the handle move the tile, the others make room, and Done saves the layout of this class", async () => {
		const user = await edit();
		const before = dataOf("CPU").left;
		screen.getByRole("button", { name: "Move CPU" }).focus();
		await user.keyboard("{ArrowRight}");
		await waitFor(() => expect(dataOf("CPU").left).not.toBe(before));
		await user.click(screen.getByRole("button", { name: "Done" }));
		await waitFor(() => expect(mocks.set).toHaveBeenCalledTimes(1));
		const call = saved(0);
		expect(call.widthClass).toBe("desktop");
		// the version says which columns the positions count: a save without it is refused
		expect(mocks.set.mock.calls[0]?.[0]).toMatchObject({ version: 2 });
		const at = (id: string) => call.placements.find((p) => p.id === id);
		expect([at("cpu")?.x, at("cpu")?.y]).toEqual([3, 0]);
		// memory was where the CPU went: the two swap places
		expect([at("memory")?.x, at("memory")?.y]).toEqual([0, 0]);
		expect(screen.queryByRole("region", { name: "Edit Overview" })).toBeNull();
	});

	it("ArrowDown on the handle moves the tile down: CPU goes below the Disks tile that was under it", async () => {
		const user = await edit();
		screen.getByRole("button", { name: "Move CPU" }).focus();
		await user.keyboard("{ArrowDown}");
		await user.click(screen.getByRole("button", { name: "Done" }));
		await waitFor(() => expect(mocks.set).toHaveBeenCalledTimes(1));
		const at = (id: string) => saved(0).placements.find((p) => p.id === id);
		expect(at("cpu")?.y).toBeGreaterThan(at("disks")?.y ?? 0);
		expect(at("disks")?.y).toBeGreaterThan(0);
	});

	it("a tile whose feature is off stays in the stored layout, with its size and settings, when the owner edits", async () => {
		const withMachines = {
			...STORED,
			classes: {
				...STORED.classes,
				desktop: {
					placements: [
						...(STORED.classes.desktop?.placements ?? []),
						{
							...tile("machines", "machines", 6, 0, "6x1"),
							config: { keep: "me" },
						},
					],
				},
			},
		} as HomeLayout;
		mocks.get.mockResolvedValue(withMachines);
		const user = await edit();
		// the Machines tile needs the machines feature, which this host does not have: it is not drawn
		expect(screen.queryByRole("region", { name: "Machines" })).toBeNull();
		screen.getByRole("button", { name: "Move CPU" }).focus();
		await user.keyboard("{ArrowRight}");
		await user.click(screen.getByRole("button", { name: "Done" }));
		await waitFor(() => expect(mocks.set).toHaveBeenCalledTimes(1));
		const kept = (
			saved(0).placements as {
				id: string;
				x: number;
				y: number;
				size: string;
				config?: unknown;
			}[]
		).find((p) => p.id === "machines");
		expect(kept).toEqual({
			id: "machines",
			kind: "machines",
			x: 6,
			y: 0,
			size: "6x1",
			config: { keep: "me" },
		});
	});

	it("the Backups tile is not drawn where the host has no Backups app, and its placement survives a save", async () => {
		const withBackups = {
			...STORED,
			classes: {
				...STORED.classes,
				desktop: {
					placements: [
						...(STORED.classes.desktop?.placements ?? []),
						{
							...tile("backups", "backups", 6, 0, "6x1"),
							config: { keep: "me" },
						},
					],
				},
			},
		} as HomeLayout;
		mocks.get.mockResolvedValue(withBackups);
		const user = await edit();
		expect(screen.queryByRole("region", { name: "Backups" })).toBeNull();
		screen.getByRole("button", { name: "Move CPU" }).focus();
		await user.keyboard("{ArrowRight}");
		await user.click(screen.getByRole("button", { name: "Done" }));
		await waitFor(() => expect(mocks.set).toHaveBeenCalledTimes(1));
		const kept = saved(0).placements.find((p) => p.id === "backups");
		expect(kept).toEqual({
			id: "backups",
			kind: "backups",
			x: 6,
			y: 0,
			size: "6x1",
			config: { keep: "me" },
		});
	});

	it("a tile whose feature turns on while the owner edits is not dropped by the next save, and a tile hidden in the session stays hidden", async () => {
		const withMachines = {
			...STORED,
			classes: {
				...STORED.classes,
				desktop: {
					placements: [
						...(STORED.classes.desktop?.placements ?? []),
						tile("machines", "machines", 6, 0),
					],
				},
			},
		} as HomeLayout;
		mocks.get.mockResolvedValue(withMachines);
		const user = await edit();
		expect(screen.queryByRole("region", { name: "Machines" })).toBeNull();
		screen.getByRole("button", { name: "Move CPU" }).focus();
		await user.keyboard("{ArrowRight}");
		// the host's feature list changes in another window
		act(() => client.setQueryData(["features"], ["home", "machines"]));
		await user.click(screen.getByRole("button", { name: "Hide Memory" }));
		await user.click(screen.getByRole("button", { name: "Done" }));
		await waitFor(() => expect(mocks.set).toHaveBeenCalled());
		const last = saved(mocks.set.mock.calls.length - 1).placements;
		expect(last.map((p) => p.id)).toContain("machines");
		expect(last.map((p) => p.id)).toContain("cpu");
		expect(last.map((p) => p.id)).not.toContain("memory");
	});

	it("after the minus button hides a tile, focus goes to the next tile in reading order, then the previous one, then Add tile", async () => {
		const user = await edit();
		await user.click(screen.getByRole("button", { name: "Hide Memory" }));
		await waitFor(() =>
			expect(document.activeElement).toBe(
				screen.getByRole("button", { name: "Move Disks" }),
			),
		);
		// the last tile in reading order: focus goes back to the one before it
		await user.click(screen.getByRole("button", { name: "Hide Disks" }));
		await waitFor(() =>
			expect(document.activeElement).toBe(
				screen.getByRole("button", { name: "Move CPU" }),
			),
		);
		await user.click(screen.getByRole("button", { name: "Hide CPU" }));
		await waitFor(() =>
			expect(document.activeElement).toBe(
				screen.getByRole("button", { name: "Add tile" }),
			),
		);
	});

	it("ArrowDown moves a tile that rests above a hole (a wide tile under it rests on another column)", async () => {
		const holed = {
			...STORED,
			classes: {
				...STORED.classes,
				desktop: {
					placements: [
						tile("cpu", "cpu", 0, 0),
						tile("memory", "memory", 3, 0),
						tile("reachability", "reachability", 3, 1),
						tile("disks", "disks", 0, 2, "6x1"),
					],
				},
			},
		} as HomeLayout;
		mocks.get.mockResolvedValue(holed);
		const user = await edit();
		screen.getByRole("button", { name: "Move CPU" }).focus();
		await user.keyboard("{ArrowDown}");
		await user.click(screen.getByRole("button", { name: "Done" }));
		await waitFor(() => expect(mocks.set).toHaveBeenCalledTimes(1));
		const at = (id: string) => saved(0).placements.find((p) => p.id === id);
		expect(at("cpu")?.y).toBeGreaterThan(at("disks")?.y ?? 0);
	});

	it("Shift and the arrow keys on the handle resize by one column or one row", async () => {
		const user = await edit();
		screen.getByRole("button", { name: "Move CPU" }).focus();
		await user.keyboard("{Shift>}{ArrowRight}{/Shift}");
		expect(dataOf("CPU").size).toBe("4x1");
		await user.keyboard("{Shift>}{ArrowLeft}{ArrowLeft}{ArrowLeft}{/Shift}");
		expect(dataOf("CPU").size).toBe("2x1");
		// two rows need four columns for this tile
		await user.keyboard("{Shift>}{ArrowDown}{/Shift}");
		expect(dataOf("CPU").size).toBe("4x2");
		await user.keyboard("{Shift>}{ArrowUp}{/Shift}");
		expect(dataOf("CPU").size).toBe("4x1");
	});

	it("the corner is a button: the arrows resize, and the line above the grid says the size and the smallest width", async () => {
		const user = await edit();
		expect(
			screen.getByText(
				"Choose a corner to start: drag it, or press the arrow keys.",
			),
		).toBeTruthy();
		expect(screen.queryByRole("button", { name: "Size of CPU" })).toBeNull();
		const corner = screen.getByRole("button", { name: "Resize CPU" });
		// the mark runs from the top left to the bottom right, as the corner drags
		expect(
			corner.querySelector("svg")?.classList.contains("lucide-move-diagonal-2"),
		).toBe(true);
		corner.focus();
		await user.keyboard("{ArrowLeft}");
		const least =
			"CPU: 2 of 12 columns wide, 1 row high. This is its smallest width.";
		expect(dataOf("CPU").size).toBe("2x1");
		// the line above the grid, and the same words read out
		expect(screen.getAllByText(least)).toHaveLength(2);
		const readOut = () =>
			document.querySelector('.hm-grid + [role="status"]')?.textContent;
		expect(readOut()).toBe(least);
		await waitFor(() => expect(mocks.set).toHaveBeenCalledTimes(1));
		// at the smallest width nothing moves and nothing is saved, but the words are read out again
		await user.keyboard("{ArrowLeft}");
		expect(dataOf("CPU").size).toBe("2x1");
		expect(readOut()).not.toBe(least);
		expect(readOut()?.trim()).toBe(least);
		await user.keyboard("{ArrowLeft}");
		expect(readOut()).toBe(least);
		await act(() => new Promise((done) => setTimeout(done, 800)));
		expect(mocks.set).toHaveBeenCalledTimes(1);
		await user.keyboard("{ArrowRight}");
		expect(readOut()).toBe("CPU: 3 of 12 columns wide, 1 row high.");
		await user.click(screen.getByRole("button", { name: "Done" }));
		await waitFor(() => expect(mocks.set).toHaveBeenCalled());
		const last = saved(mocks.set.mock.calls.length - 1).placements;
		expect(last.find((p) => p.id === "cpu")?.size).toBe("3x1");
	});

	it("a tile at the right edge says why it gets no wider", async () => {
		mocks.get.mockResolvedValue({
			...STORED,
			classes: {
				desktop: {
					placements: [
						tile("cpu", "cpu", 0, 0),
						tile("memory", "memory", 9, 0),
						tile("disks", "disks", 0, 1, "row"),
					],
				},
			},
		} as HomeLayout);
		const user = await edit();
		const readOut = () =>
			document.querySelector('.hm-grid + [role="status"]')?.textContent;
		screen.getByRole("button", { name: "Resize Memory" }).focus();
		await user.keyboard("{ArrowRight}");
		const stuck =
			"Memory: 3 of 12 columns wide, 1 row high. It is at the right edge. Move it left to make it wider.";
		expect(screen.getAllByText(stuck)).toHaveLength(2);
		expect(readOut()).toBe(stuck);
		// the next change says only the size
		await user.keyboard("{ArrowLeft}");
		expect(readOut()).toBe(
			"Memory: 2 of 12 columns wide, 1 row high. This is its smallest width.",
		);
		expect(screen.queryByText(stuck)).toBeNull();
		// a tile across the whole row is as wide as it gets: nothing to move
		screen.getByRole("button", { name: "Resize Disks" }).focus();
		await user.keyboard("{ArrowRight}");
		expect(readOut()).toBe("Disks: 12 of 12 columns wide, 1 row high.");
	});

	it("a phone has no free sizes: the corner opens the size menu, and a tile has only its handle and hide", async () => {
		mockViewport(false);
		mocks.get.mockResolvedValue({
			...STORED,
			classes: {
				phone: {
					placements: [
						tile("cpu", "cpu", 0, 0, "1x1"),
						tile("quick-actions", "quick-actions", 0, 1, "2x1"),
					],
				},
			},
		} as HomeLayout);
		renderHome();
		await screen.findByRole("region", { name: "CPU" });
		const user = userEvent.setup();
		await user.click(screen.getByRole("button", { name: "Edit" }));
		await screen.findByRole("region", { name: "Edit Overview" });
		expect(screen.queryByText(/Choose a corner/)).toBeNull();
		// the hint names what a phone has: the corner is the size menu
		expect(
			screen.getByRole("region", { name: "Edit Overview" }).textContent,
		).toContain(
			"Drag a tile by its handle to move it, tap or drag its corner to resize it, or hide it. The status line stays on top.",
		);
		expect(screen.queryByRole("button", { name: "Resize CPU" })).toBeNull();
		for (const name of ["CPU", "Quick actions"]) {
			const controls = region(name).querySelectorAll(".hm-edit button");
			expect([...controls].map((b) => b.getAttribute("aria-label"))).toEqual([
				`Move ${name}`,
				`Hide ${name}`,
			]);
		}
		// what the tile shows is chosen from the same menu
		await user.click(
			screen.getByRole("button", { name: "Size of Quick actions" }),
		);
		const own = await screen.findByRole("dialog", {
			name: "Size of Quick actions",
		});
		expect(
			within(own).getByRole("button", { name: "Choose what it shows" }),
		).toBeTruthy();
		await user.keyboard("{Escape}");
		await user.click(screen.getByRole("button", { name: "Size of CPU" }));
		// a phone shows the menu as a sheet of buttons
		const sheet = await screen.findByRole("dialog", { name: "Size of CPU" });
		const items = within(sheet).getAllByRole("button");
		expect(items.map((i) => i.textContent)).toEqual([
			"Small (1 × 1)",
			"Wide (2 × 1)",
			"Large (2 × 2)",
		]);
		await user.click(items[1] as HTMLElement);
		expect(dataOf("CPU").size).toBe("2x1");
	});

	it("− hides a tile, and Add tile lists it again (no dead end)", async () => {
		// no tile reports itself on screen: the gallery cards draw no previews here (their data is the tiles' own tests)
		vi.stubGlobal(
			"IntersectionObserver",
			class {
				observe() {}
				disconnect() {}
			},
		);
		onTestFinished(() => void vi.unstubAllGlobals());
		const user = await edit();
		await user.click(screen.getByRole("button", { name: "Hide Memory" }));
		expect(screen.queryByRole("region", { name: "Memory" })).toBeNull();
		await user.click(screen.getByRole("button", { name: "Add tile" }));
		const panel = await screen.findByRole("complementary", {
			name: "Add tile",
		});
		await user.click(within(panel).getByRole("button", { name: "Add Memory" }));
		expect(await screen.findByRole("region", { name: "Memory" })).toBeTruthy();
	});

	it("Add tile opens a panel beside the grid; Enter adds and marks the tile, Escape closes back to Add tile", async () => {
		vi.stubGlobal(
			"IntersectionObserver",
			class {
				observe() {}
				disconnect() {}
			},
		);
		onTestFinished(() => void vi.unstubAllGlobals());
		const user = await edit();
		const bar = screen.getByRole("region", { name: "Edit Overview" });
		const add = within(bar).getByRole("button", { name: "Add tile" });
		expect(add.getAttribute("aria-expanded")).toBe("false");
		expect(bar.textContent).toContain("resize it from its corner");
		await user.click(add);
		expect(add.getAttribute("aria-expanded")).toBe("true");
		expect(bar.textContent).toContain(
			"Drag a tile from the panel into the grid, or press Enter on it.",
		);
		const clock = screen.getByRole("button", { name: "Add Clock and uptime" });
		clock.focus();
		await user.keyboard("{Enter}");
		const tileNow = await screen.findByRole("region", {
			name: "Clock and uptime",
		});
		expect(tileNow.className).toContain("is-new");
		// the panel stays for the next one, the focus on its card, which now says where the tile is
		expect(document.activeElement).toBe(
			screen.getByRole("button", {
				name: "Add Clock and uptime, already on the Overview",
			}),
		);
		expect(screen.getByText("Clock and uptime added")).toBeTruthy();
		await user.keyboard("{Escape}");
		expect(
			screen.queryByRole("complementary", { name: "Add tile" }),
		).toBeNull();
		await waitFor(() => expect(document.activeElement).toBe(add));
		expect(add.getAttribute("aria-expanded")).toBe("false");
		// Done ends it too: the next Edit starts without the panel
		await user.click(add);
		await user.click(screen.getByRole("button", { name: "Done" }));
		await user.click(screen.getByRole("button", { name: "Edit" }));
		expect(
			screen.queryByRole("complementary", { name: "Add tile" }),
		).toBeNull();
	});

	/** Edit mode with the panel open, the grid given a size, and a card of it to press and drag. */
	async function dragCard() {
		vi.stubGlobal(
			"IntersectionObserver",
			class {
				observe() {}
				disconnect() {}
			},
		);
		onTestFinished(() => void vi.unstubAllGlobals());
		const user = await edit();
		await user.click(screen.getByRole("button", { name: "Add tile" }));
		const card = screen.getByRole("button", { name: "Add Clock and uptime" });
		const grid = document.querySelector(".hm-grid") as HTMLElement;
		// 12 columns of 88 px and 12 px gaps
		Object.defineProperty(grid, "clientWidth", { value: 1188 });
		grid.getBoundingClientRect = () =>
			({
				left: 0,
				right: 1188,
				top: 0,
				bottom: 316,
				width: 1188,
				height: 316,
			}) as DOMRect;
		return {
			user,
			press: (x: number, y: number) =>
				fireEvent.pointerDown(card, {
					pointerType: "mouse",
					button: 0,
					clientX: x,
					clientY: y,
				}),
			to: (x: number, y: number) =>
				fireEvent.pointerMove(window, { clientX: x, clientY: y }),
			up: (x: number, y: number) =>
				fireEvent.pointerUp(window, { clientX: x, clientY: y }),
		};
	}

	/** Makes what holds the Overview scroll, 200 px of it in sight. */
	function scrolls(content = 1000) {
		const view = document.body.firstElementChild as HTMLElement;
		view.style.overflowY = "auto";
		Object.defineProperty(view, "scrollHeight", { value: content });
		Object.defineProperty(view, "clientHeight", { value: 200 });
		Object.defineProperty(view, "scrollTop", { value: 0, writable: true });
		view.getBoundingClientRect = () => ({ top: 0, bottom: 200 }) as DOMRect;
		return view;
	}

	const frames = () => new Promise((resolve) => setTimeout(resolve, 80));

	it.each([
		["there is more to scroll to", 1000],
		["all of it fits", 200],
	])(
		"a card let go below what is in sight adds nothing: %s",
		async (_, content) => {
			const { press, to, up } = await dragCard();
			scrolls(content);
			press(1300, 100);
			to(650, 250);
			expect(document.querySelector(".hm-ghost")).toBeNull();
			up(650, 250);
			expect(
				screen.queryByRole("region", { name: "Clock and uptime" }),
			).toBeNull();
		},
	);

	it("a drag scrolls the view only once the pointer is over the grid", async () => {
		const { press, to } = await dragCard();
		const view = scrolls();
		// a low card: its own place is in the edge zone, beside the grid
		press(1300, 190);
		to(1290, 190);
		await frames();
		expect(view.scrollTop).toBe(0);
		to(650, 190);
		await waitFor(() => expect(view.scrollTop).toBeGreaterThan(0));
		fireEvent.keyDown(window, { key: "Escape" });
	});

	it("a drag ends when the window changes to another number of columns", async () => {
		const viewport = mockViewport(true);
		const { press, to } = await dragCard();
		press(1300, 100);
		to(650, 20);
		expect(document.querySelector(".hm-lift")).not.toBeNull();
		viewport.setDesktop(false);
		expect(document.querySelector(".hm-lift")).toBeNull();
		expect(document.querySelector(".hm-ghost")).toBeNull();
	});

	it("says a tile was added each time, and Add tile closes the panel it opened", async () => {
		const { user } = await dragCard();
		const said = () =>
			document.querySelector(".hm-grid + [role=status]")?.textContent;
		await user.click(
			screen.getByRole("button", { name: "Add Clock and uptime" }),
		);
		const first = said();
		expect(first).toBe("Clock and uptime added");
		await user.click(
			screen.getByRole("button", {
				name: "Add Clock and uptime, already on the Overview",
			}),
		);
		expect(said()).not.toBe(first);
		const add = screen.getByRole("button", { name: "Add tile" });
		await user.click(add);
		expect(
			screen.queryByRole("complementary", { name: "Add tile" }),
		).toBeNull();
		expect(add.getAttribute("aria-expanded")).toBe("false");
		expect(document.activeElement).toBe(add);
	});

	it("a card dragged into the grid lands in the cell it is dropped on, and Escape gives it up", async () => {
		const { user, press, to } = await dragCard();

		press(1300, 100);
		to(910, 20);
		expect(document.querySelector(".hm-ghost")).not.toBeNull();
		expect(document.querySelector(".hm-lift")?.textContent).toBe(
			"Clock and uptime",
		);
		fireEvent.keyDown(window, { key: "Escape" });
		expect(document.querySelector(".hm-ghost")).toBeNull();
		expect(document.querySelector(".hm-lift")).toBeNull();
		expect(
			screen.getByRole("complementary", { name: "Add tile" }),
		).toBeTruthy();

		// outside the grid it is given up too
		press(1300, 100);
		to(910, 20);
		fireEvent.pointerUp(window, { clientX: 1300, clientY: 100 });
		expect(
			screen.queryByRole("region", { name: "Clock and uptime" }),
		).toBeNull();

		press(1300, 100);
		to(650, 20);
		fireEvent.pointerUp(window, { clientX: 650, clientY: 20 });
		expect(
			await screen.findByRole("region", { name: "Clock and uptime" }),
		).toBeTruthy();
		await user.click(screen.getByRole("button", { name: "Done" }));
		await waitFor(() => expect(mocks.set).toHaveBeenCalledTimes(1));
		const placed = saved(0).placements.filter((p) => p.id.startsWith("clock"));
		expect(placed.map((p) => [p.x, p.y, p.size])).toEqual([[6, 0, "3x1"]]);
	});

	it("Reset layout resets the current width class only", async () => {
		const user = await edit();
		await user.click(screen.getByRole("button", { name: "Reset layout" }));
		await waitFor(() => expect(mocks.reset).toHaveBeenCalledTimes(1));
		expect(mocks.reset).toHaveBeenCalledWith({
			version: 2,
			widthClass: "desktop",
		});
		await waitFor(() => {
			const cached = client.getQueryData<HomeLayout>(homeLayoutKey);
			expect(cached?.classes.desktop).toBeUndefined();
			expect(cached?.classes.phone?.placements).toHaveLength(2);
		});
		// the default layout of the class is back, with the tiles of the dashboard
		expect(await screen.findByRole("region", { name: "Network" })).toBeTruthy();
	});

	it("a save the server refuses rolls the grid back and says so in a toast", async () => {
		mocks.set.mockRejectedValue(new Error("The database is read only"));
		const user = await edit();
		await user.click(screen.getByRole("button", { name: "Hide Memory" }));
		expect(screen.queryByRole("region", { name: "Memory" })).toBeNull();
		await user.click(screen.getByRole("button", { name: "Done" }));
		expect(await screen.findByText("Could not save the layout")).toBeTruthy();
		// the stored layout is what it was, and so is the grid
		await waitFor(() =>
			expect(
				client.getQueryData<HomeLayout>(homeLayoutKey)?.classes.desktop
					?.placements,
			).toHaveLength(3),
		);
		expect(await screen.findByRole("region", { name: "Memory" })).toBeTruthy();
	});

	it("an optimistic save shows the new layout before the server answers", async () => {
		let answer: (value: unknown) => void = () => {};
		mocks.set.mockImplementation(
			() =>
				new Promise((resolve) => {
					answer = resolve;
				}),
		);
		const user = await edit();
		await user.click(screen.getByRole("button", { name: "Hide Memory" }));
		await user.click(screen.getByRole("button", { name: "Done" }));
		await waitFor(() => expect(mocks.set).toHaveBeenCalled());
		expect(
			client
				.getQueryData<HomeLayout>(homeLayoutKey)
				?.classes.desktop?.placements.some((p) => p.id === "memory"),
		).toBe(false);
		answer(STORED);
	});

	it("tiles are not links while editing, and open their app otherwise", async () => {
		renderHome();
		await screen.findByRole("region", { name: "Disks" });
		const open = within(region("CPU")).getByRole("link", { name: "Open CPU" });
		expect(open.getAttribute("href")).toBe("/activity/processes?box=local");
		expect(
			within(region("Disks"))
				.getByRole("link", { name: "Open Disks" })
				.getAttribute("href"),
		).toBe("/disk?box=local");
		const user = userEvent.setup();
		await user.click(screen.getByRole("button", { name: "Edit" }));
		expect(
			within(region("CPU")).queryByRole("link", { name: "Open CPU" }),
		).toBeNull();
	});
});

describe("long press", () => {
	it("a finger resting on a tile for 500 ms enters edit mode, a short touch does not", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		try {
			renderHome();
			await screen.findByRole("region", { name: "Disks" });
			const cpu = region("CPU");
			fireEvent.pointerDown(cpu, {
				pointerType: "touch",
				clientX: 5,
				clientY: 5,
			});
			await act(async () => {
				await vi.advanceTimersByTimeAsync(200);
			});
			fireEvent.pointerUp(cpu, { pointerType: "touch" });
			await act(async () => {
				await vi.advanceTimersByTimeAsync(600);
			});
			expect(
				screen.queryByRole("region", { name: "Edit Overview" }),
			).toBeNull();

			fireEvent.pointerDown(cpu, {
				pointerType: "touch",
				clientX: 5,
				clientY: 5,
			});
			await act(async () => {
				await vi.advanceTimersByTimeAsync(520);
			});
			expect(
				screen.getByRole("region", { name: "Edit Overview" }),
			).toBeTruthy();
		} finally {
			vi.useRealTimers();
		}
	});

	it("a finger that moves is a scroll, not a long press", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		try {
			renderHome();
			await screen.findByRole("region", { name: "Disks" });
			const cpu = region("CPU");
			fireEvent.pointerDown(cpu, {
				pointerType: "touch",
				clientX: 5,
				clientY: 5,
			});
			fireEvent.pointerMove(cpu, {
				pointerType: "touch",
				clientX: 5,
				clientY: 60,
			});
			await act(async () => {
				await vi.advanceTimersByTimeAsync(700);
			});
			expect(
				screen.queryByRole("region", { name: "Edit Overview" }),
			).toBeNull();
		} finally {
			vi.useRealTimers();
		}
	});

	it("a mouse never starts one", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		try {
			renderHome();
			await screen.findByRole("region", { name: "Disks" });
			fireEvent.pointerDown(region("CPU"), { pointerType: "mouse", button: 0 });
			await act(async () => {
				await vi.advanceTimersByTimeAsync(700);
			});
			expect(
				screen.queryByRole("region", { name: "Edit Overview" }),
			).toBeNull();
		} finally {
			vi.useRealTimers();
		}
	});
});
