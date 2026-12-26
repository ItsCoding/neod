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
import { HomePage } from "./HomePage";
import { homeLayoutKey } from "./layout-queries";

const mocks = vi.hoisted(() => ({
	get: vi.fn(),
	set: vi.fn(),
	reset: vi.fn(),
}));

vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		host: {
			info: {
				query: () =>
					Promise.resolve({ hostname: "h", os: "Debian", timeZone: "UTC" }),
			},
		},
		features: { list: { query: () => Promise.resolve(["home"]) } },
		attention: {
			list: { query: () => Promise.resolve([]) },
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
	size = "1x1",
) => ({ id, kind, x, y, size });

const STORED: HomeLayout = {
	version: 1,
	classes: {
		desktop: {
			placements: [
				tile("cpu", "cpu", 0, 0),
				tile("memory", "memory", 1, 0),
				tile("disks", "disks", 0, 1, "2x1"),
			],
		},
		phone: {
			placements: [tile("cpu", "cpu", 0, 0), tile("memory", "memory", 1, 0)],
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

describe("the Overview grid in edit mode", () => {
	it("shows the stored layout of the width class: the tiles it has, none it does not", async () => {
		renderHome();
		await screen.findByRole("region", { name: "Disks" });
		expect(screen.getByRole("region", { name: "CPU" })).toBeTruthy();
		expect(screen.getByRole("region", { name: "Memory" })).toBeTruthy();
		expect(screen.queryByRole("region", { name: "Network" })).toBeNull();
		expect(dataOf("Disks").size).toBe("2x1");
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
		const at = (id: string) => call.placements.find((p) => p.id === id);
		expect([at("cpu")?.x, at("cpu")?.y]).toEqual([1, 0]);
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
							...tile("machines", "machines", 2, 0, "2x1"),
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
			x: 2,
			y: 0,
			size: "2x1",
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
							...tile("backups", "backups", 2, 0, "2x1"),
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
			x: 2,
			y: 0,
			size: "2x1",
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
						tile("machines", "machines", 2, 0),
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
						tile("memory", "memory", 1, 0),
						tile("reachability", "reachability", 1, 1),
						tile("disks", "disks", 0, 2, "2x1"),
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

	it("Shift and the arrow keys resize to the sizes the tile supports, and never to one it does not", async () => {
		const user = await edit();
		const handle = screen.getByRole("button", { name: "Move CPU" });
		handle.focus();
		await user.keyboard("{Shift>}{ArrowRight}{/Shift}");
		expect(dataOf("CPU").size).toBe("2x1");
		await user.keyboard("{Shift>}{ArrowDown}{/Shift}");
		expect(dataOf("CPU").size).toBe("2x2");
		// 2x2 is the largest the CPU tile supports
		await user.keyboard("{Shift>}{ArrowRight}{/Shift}");
		expect(dataOf("CPU").size).toBe("2x2");
		// no 1 x 2 for the CPU tile: narrower from 2 x 2 is refused, shorter is 2 x 1, then 1 x 1
		await user.keyboard("{Shift>}{ArrowLeft}{/Shift}");
		expect(dataOf("CPU").size).toBe("2x2");
		await user.keyboard("{Shift>}{ArrowUp}{/Shift}");
		expect(dataOf("CPU").size).toBe("2x1");
		await user.keyboard("{Shift>}{ArrowLeft}{/Shift}");
		expect(dataOf("CPU").size).toBe("1x1");
	});

	it("the size menu offers the sizes of the tile", async () => {
		const user = await edit();
		await user.click(screen.getByRole("button", { name: "Size of CPU" }));
		const items = await screen.findAllByRole("menuitem");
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
		const dialog = await screen.findByRole("dialog", { name: "Add tile" });
		expect(
			within(dialog).getByRole("button", { name: "Add Memory, Small (1 × 1)" }),
		).toBeTruthy();
		await user.click(
			within(dialog).getByRole("button", { name: "Add Memory, Small (1 × 1)" }),
		);
		expect(await screen.findByRole("region", { name: "Memory" })).toBeTruthy();
	});

	it("Reset layout resets the current width class only", async () => {
		const user = await edit();
		await user.click(screen.getByRole("button", { name: "Reset layout" }));
		await waitFor(() => expect(mocks.reset).toHaveBeenCalledTimes(1));
		expect(mocks.reset).toHaveBeenCalledWith({ widthClass: "desktop" });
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
		).toBe("/disk");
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
