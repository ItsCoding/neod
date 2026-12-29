import type {
	DeviceView,
	FlowRow,
	LanDevice,
	PublicHostname,
} from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
	item as backupItem,
	summary as backupSummary,
} from "@/features/backups/test-fixtures";
import { uptimeText } from "./ClockTile";
import { stateOfHostname } from "./PublishedAppsTile";
import { tileDef } from "./registry";
import { activeDevices } from "./SessionsTile";
import { NotesConfig } from "./sheets/NotesConfig";
import { topTalkers } from "./talkers";

const mocks = vi.hoisted(() => ({
	features: ["activity", "updates", "settings.backups"] as string[],
	traffic: { enabled: false, prereq: { acct: true } } as unknown,
	devices: [] as unknown[],
	wake: vi.fn(),
	checkAll: vi.fn(),
	runAll: vi.fn(),
	backupItems: [] as unknown[],
	notes: [] as unknown[],
	noteText: vi.fn(),
	backupSummary: {} as unknown,
	toast: Object.assign(vi.fn(), { error: vi.fn() }),
}));

vi.mock("@/lib/features", () => ({ useFeatures: () => mocks.features }));
vi.mock("@/components/ui/toast", () => ({ useToast: () => mocks.toast }));
vi.mock("@/features/access/useAccess", () => ({ useAccess: () => undefined }));
vi.mock("@/features/notes/queries", () => ({
	useNotesTree: () => ({ data: mocks.notes, isPending: false }),
}));
vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		netflows: { status: { query: async () => mocks.traffic } },
		lan: {
			topology: {
				query: async () => ({ devices: mocks.devices, tailnet: [] }),
			},
			wake: { mutate: mocks.wake },
			wakeState: {
				query: async () => ({
					state: "idle",
					sentAt: null,
					answeredAfterMs: null,
				}),
			},
		},
		maintenance: { checkAll: { mutate: mocks.checkAll } },
		home: { noteText: { query: mocks.noteText } },
		backups: {
			items: {
				runAll: { mutate: mocks.runAll },
				list: { query: async () => mocks.backupItems },
				summary: { query: async () => mocks.backupSummary },
			},
		},
	},
}));
// the Backups app's own confirmation asks the owner's password only when the server says so; not in these tests
vi.mock("@/features/auth/ConfirmDialog", () => ({
	useRetryAfterConfirm: () => (run: () => Promise<unknown>) => run(),
}));
vi.mock("@/components/shell/nav", () => ({
	NavLink: ({ href, children }: { href: string; children?: ReactNode }) => (
		<a href={href}>{children}</a>
	),
}));
vi.mock("./home-data", () => ({
	useHomeData: () => ({ latest: undefined, series: [] }),
	useTileActive: () => true,
}));

const flow = (over: Partial<FlowRow>): FlowRow => ({
	owner: "stack:a",
	ownerLabel: "a",
	ownerKind: "stack",
	direction: "out",
	peerIp: "10.0.0.5",
	peerName: "",
	nameSource: "ip",
	port: 443,
	proto: "tcp",
	scope: "lan",
	bytesIn: 0,
	bytesOut: 0,
	connections: 1,
	firstSeen: 0,
	lastSeen: 0,
	isNew: false,
	lossy: false,
	...over,
});
const device = (over: Partial<LanDevice>): LanDevice =>
	({
		mac: "aa:bb:cc:dd:ee:01",
		displayName: "Gaming PC",
		online: false,
		pinned: true,
		vm: null,
		ipv4: "10.0.0.5",
		ipv6: [],
		...over,
	}) as LanDevice;

function show(
	kind: Parameters<typeof tileDef>[0],
	size: "1x1" | "2x1" | "1x2" | "2x2",
	config?: never,
) {
	const def = tileDef(kind);
	if (!def) throw new Error(kind);
	const Tile = def.component;
	return render(
		<QueryClientProvider
			client={
				new QueryClient({ defaultOptions: { queries: { retry: false } } })
			}
		>
			<Tile size={size} config={config} editing={false} />
		</QueryClientProvider>,
	);
}

beforeEach(() => {
	mocks.features = ["activity", "updates", "settings.backups"];
	mocks.traffic = { enabled: false, prereq: { acct: true } };
	mocks.devices = [];
	mocks.notes = [];
	for (const m of [
		mocks.wake,
		mocks.checkAll,
		mocks.runAll,
		mocks.noteText,
		mocks.toast,
		mocks.toast.error,
	])
		m.mockReset();
});

describe("top talkers", () => {
	it("adds the LAN and tailnet peers up by address, names them from the map, and leaves the internet out", () => {
		const rows = [
			flow({ peerIp: "10.0.0.5", bytesIn: 100, bytesOut: 50 }),
			flow({ peerIp: "10.0.0.5", direction: "in", bytesIn: 10, bytesOut: 0 }),
			flow({ peerIp: "10.0.0.9", peerName: "printer.lan", bytesIn: 400 }),
			flow({ peerIp: "100.64.0.2", scope: "tailscale", bytesOut: 5 }),
			flow({ peerIp: "93.184.216.34", scope: "internet", bytesIn: 9_999_999 }),
		];
		const talkers = topTalkers(rows, [device({})]);
		expect(talkers.map((t) => [t.name, t.bytesIn + t.bytesOut, t.mac])).toEqual(
			[
				["printer.lan", 400, null],
				["Gaming PC", 160, "aa:bb:cc:dd:ee:01"],
				["100.64.0.2", 5, null],
			],
		);
	});
});

describe("small models", () => {
	it("uptime reads in days, hours or minutes", () => {
		expect(uptimeText(30)).toBe("1 min");
		expect(uptimeText(3 * 3600 + 120)).toBe("3 h 2 min");
		expect(uptimeText(2 * 86400 + 5 * 3600)).toBe("2 days 5 h");
		expect(uptimeText(86400)).toBe("1 day 0 h");
	});

	it("a device counts as signed in when it was seen in the last quarter hour and is not revoked", () => {
		const d = (
			id: string,
			lastSeenAt: number | null,
			revokedAt: number | null,
		) => ({ id, lastSeenAt, revokedAt }) as DeviceView;
		const now = 10_000_000;
		expect(
			activeDevices(
				[
					d("a", now - 60_000, null),
					d("b", now - 3_600_000, null),
					d("c", null, null),
					d("d", now - 1000, now - 500),
				],
				now,
			).map((x) => x.id),
		).toEqual(["a"]);
	});

	it("a public address is up, setting up, off or in trouble", () => {
		const h = (over: Partial<PublicHostname>) =>
			({
				enabled: true,
				dns: "ok",
				lastCheck: { ok: true },
				...over,
			}) as PublicHostname;
		expect(stateOfHostname(h({})).label).toBe("Up");
		expect(stateOfHostname(h({ enabled: false })).label).toBe("Off");
		expect(stateOfHostname(h({ dns: "pending" })).label).toBe("Setting up");
		expect(stateOfHostname(h({ dns: "conflict" })).label).toBe("DNS problem");
		expect(
			stateOfHostname(h({ lastCheck: { ok: false } as never })).label,
		).toBe("Not answering");
	});
});

describe("the traffic tiles with traffic off", () => {
	it.each(["network-globe", "connections", "traffic", "top-talkers"] as const)(
		"%s says traffic is off and links to Traffic",
		async (kind) => {
			show(kind, "2x2");
			expect(await screen.findByText(/Network traffic is off/)).toBeTruthy();
			expect(
				screen.getByRole("link", { name: "Open Traffic" }).getAttribute("href"),
			).toBe("/network/traffic");
		},
	);
});

describe("Wake on the Network devices tile", () => {
	it("asks first, then sends the packet to that device", async () => {
		mocks.devices = [device({})];
		mocks.wake.mockResolvedValue({ status: "sent" });
		show("network-devices", "1x2");
		await userEvent.click(
			await screen.findByRole("button", { name: "Wake Gaming PC" }),
		);
		const dialog = await screen.findByRole("dialog", {
			name: "Wake Gaming PC?",
		});
		expect(mocks.wake).not.toHaveBeenCalled();
		await userEvent.click(within(dialog).getByRole("button", { name: "Wake" }));
		await waitFor(() =>
			expect(mocks.wake).toHaveBeenCalledWith({ mac: "aa:bb:cc:dd:ee:01" }),
		);
	});

	it("does not wake when the question is cancelled; an online device has no Wake", async () => {
		mocks.devices = [
			device({}),
			device({ mac: "aa:bb:cc:dd:ee:02", displayName: "NAS", online: true }),
		];
		show("network-devices", "1x2");
		await userEvent.click(
			await screen.findByRole("button", { name: "Wake Gaming PC" }),
		);
		const dialog = await screen.findByRole("dialog", {
			name: "Wake Gaming PC?",
		});
		await userEvent.click(
			within(dialog).getByRole("button", { name: "Cancel" }),
		);
		expect(mocks.wake).not.toHaveBeenCalled();
		expect(screen.queryByRole("button", { name: "Wake NAS" })).toBeNull();
	});

	it("lists the chosen devices in the order chosen, else the pinned ones", async () => {
		mocks.devices = [
			device({ mac: "aa:bb:cc:dd:ee:01", displayName: "Alpha", pinned: false }),
			device({ mac: "aa:bb:cc:dd:ee:02", displayName: "Beta", pinned: true }),
			device({ mac: "aa:bb:cc:dd:ee:04", displayName: "Gamma", pinned: false }),
		];
		const { unmount } = show("network-devices", "1x2");
		expect(await screen.findByText("Beta")).toBeTruthy();
		expect(screen.queryByText("Alpha")).toBeNull();
		unmount();
		show("network-devices", "1x2", {
			macs: ["aa:bb:cc:dd:ee:04", "aa:bb:cc:dd:ee:01"],
		} as never);
		const names = (await screen.findAllByRole("link"))
			.map((l) => l.textContent ?? "")
			.filter((t) => /Alpha|Gamma|Beta/.test(t));
		expect(names[0]).toContain("Gamma");
		expect(names[1]).toContain("Alpha");
		expect(names.join()).not.toContain("Beta");
	});
});

describe("Quick actions", () => {
	const config = {
		actions: [
			{ type: "backup-all" },
			{ type: "check-updates" },
			{ type: "open", href: "/disk", label: "Disk" },
		],
	} as never;

	it("Check for updates asks first, then starts the check", async () => {
		mocks.checkAll.mockResolvedValue({ started: true });
		show("quick-actions", "2x1", config);
		await userEvent.click(
			screen.getByRole("button", { name: "Check for updates" }),
		);
		const dialog = await screen.findByRole("dialog", {
			name: "Check for updates?",
		});
		expect(mocks.checkAll).not.toHaveBeenCalled();
		await userEvent.click(
			within(dialog).getByRole("button", { name: "Check" }),
		);
		await waitFor(() => expect(mocks.checkAll).toHaveBeenCalledTimes(1));
	});

	it("Back up everything opens the Backups app's own dialog: it lists the items, then says what the server did", async () => {
		mocks.backupItems = [
			backupItem({ id: "stack-a", name: "immich" }),
			backupItem({ id: "stack-b", name: "paperless" }),
			backupItem({ id: "stack-c", name: "off one", enabled: false }),
		];
		mocks.backupSummary = backupSummary();
		mocks.runAll.mockResolvedValue({ started: 1, queued: 1 });
		show("quick-actions", "2x1", config);
		await userEvent.click(
			screen.getByRole("button", { name: "Back up everything" }),
		);
		const dialog = await screen.findByRole("dialog", {
			name: "Back up everything now",
		});
		expect(within(dialog).getByText("immich")).toBeTruthy();
		expect(within(dialog).getByText("paperless")).toBeTruthy();
		expect(within(dialog).queryByText("off one")).toBeNull();
		expect(mocks.runAll).not.toHaveBeenCalled();
		await userEvent.click(
			within(dialog).getByRole("button", { name: "Back up everything" }),
		);
		await waitFor(() => expect(mocks.runAll).toHaveBeenCalledTimes(1));
		await waitFor(() =>
			expect(mocks.toast).toHaveBeenCalledWith(
				"Backing up 1 item now, 1 more follow",
				{ kind: "success" },
			),
		);
	});

	it("Back up everything cannot start while the backup share is away", async () => {
		mocks.backupItems = [backupItem({ id: "stack-a", name: "immich" })];
		mocks.backupSummary = backupSummary({
			repository: {
				...backupSummary().repository,
				state: "unreachable",
				share: "nas",
			},
		});
		show("quick-actions", "2x1", config);
		await userEvent.click(
			screen.getByRole("button", { name: "Back up everything" }),
		);
		const dialog = await screen.findByRole("dialog", {
			name: "Back up everything now",
		});
		expect(
			await within(dialog).findByText(/backup share nas is not mounted/i),
		).toBeTruthy();
		expect(
			within(dialog)
				.getByRole("button", { name: "Back up everything" })
				.hasAttribute("disabled"),
		).toBe(true);
	});

	it("an open action is a link to the page; an action the host cannot do is left out", () => {
		mocks.features = ["settings.backups"];
		show("quick-actions", "2x1", config);
		expect(
			screen.getByRole("link", { name: "Disk" }).getAttribute("href"),
		).toBe("/disk?box=local");
		expect(
			screen.getByRole("button", { name: "Back up everything" }),
		).toBeTruthy();
		expect(
			screen.queryByRole("button", { name: "Check for updates" }),
		).toBeNull();
	});

	it("says how to choose actions when none are", () => {
		show("quick-actions", "2x1");
		expect(screen.getByText(/No actions are chosen/)).toBeTruthy();
	});
});

describe("the Notes settings sheet", () => {
	it("saves the page it shows as chosen even when the notes arrived after it opened", async () => {
		const onSave = vi.fn();
		const client = new QueryClient();
		const sheet = () => (
			<QueryClientProvider client={client}>
				<NotesConfig config={undefined} onSave={onSave} onClose={vi.fn()} />
			</QueryClientProvider>
		);
		mocks.notes = [];
		const { rerender } = render(sheet());
		// the tree arrives while the sheet is open
		mocks.notes = [
			{
				id: "abcdefghij12",
				parentId: null,
				kind: "page",
				title: "Shopping",
				sort: 0,
				tags: [],
				createdAt: 1,
				updatedAt: 2,
				trashedAt: null,
			},
		];
		rerender(sheet());
		await userEvent.click(screen.getByRole("radio", { name: "One note" }));
		const save = screen.getByRole("button", { name: "Save" });
		expect((save as HTMLButtonElement).disabled).toBe(false);
		await userEvent.click(save);
		expect(onSave).toHaveBeenCalledWith({ noteId: "abcdefghij12" });
	});
});

describe("the Notes tile with one note", () => {
	const ID = "abcdefghij12";
	const page = {
		id: ID,
		parentId: null,
		kind: "page",
		title: "Shopping",
		sort: 0,
		tags: ["home"],
		createdAt: 1,
		updatedAt: 2,
		trashedAt: null,
	};
	const config = { noteId: ID } as never;

	it("shows the text of the note, as plain text, under its title", async () => {
		mocks.notes = [page];
		mocks.noteText.mockResolvedValue({
			text: "# Shopping\nMilk <b>and</b> eggs",
			cut: false,
		});
		show("notes", "2x2", config);
		expect(
			screen.getByRole("link", { name: "Shopping" }).getAttribute("href"),
		).toBe(`/notes/${ID}`);
		const text = await screen.findByText(/Milk <b>and<\/b> eggs/);
		expect(text.querySelector("b")).toBeNull();
		expect(mocks.noteText).toHaveBeenCalledWith({ id: ID });
	});

	it("says so when the text cannot be read, and keeps the title", async () => {
		mocks.notes = [page];
		mocks.noteText.mockRejectedValue(new Error("no"));
		show("notes", "2x2", config);
		expect(await screen.findByText(/text could not be read/i)).toBeTruthy();
		expect(screen.getByRole("link", { name: "Shopping" })).toBeTruthy();
	});

	it("an empty page says it is empty", async () => {
		mocks.notes = [page];
		mocks.noteText.mockResolvedValue({ text: "", cut: false });
		show("notes", "2x2", config);
		expect(await screen.findByText("This note is empty.")).toBeTruthy();
	});
});

describe("the Notes tile and databases", () => {
	const node = (id: string, title: string, more: object = {}) => ({
		id,
		parentId: null,
		kind: "page",
		title,
		sort: 0,
		tags: [],
		createdAt: 1,
		updatedAt: 2,
		trashedAt: null,
		...more,
	});
	const DB = "database0001";

	it("leaves databases and the pages of entries out of the recent notes", async () => {
		mocks.notes = [
			node("abcdefghij12", "Shopping"),
			node(DB, "Services", { database: true }),
			node("entrypage001", "Photos", { parentId: DB, entryOf: DB }),
		];
		show("notes", "2x2");
		expect(await screen.findByRole("link", { name: /Shopping/ })).toBeTruthy();
		expect(screen.queryByText("Services")).toBeNull();
		expect(screen.queryByText("Photos")).toBeNull();
		expect(screen.getByText("1 notes")).toBeTruthy();
	});

	it("says so for a database that was chosen before, and reads no text", async () => {
		mocks.notes = [node(DB, "Services", { database: true })];
		mocks.noteText.mockClear();
		show("notes", "2x2", { noteId: DB } as never);
		expect(await screen.findByRole("link", { name: "Services" })).toBeTruthy();
		expect(screen.getByText(/This is a database/)).toBeTruthy();
		expect(mocks.noteText).not.toHaveBeenCalled();
	});

	it("does not offer databases or entry pages to choose", async () => {
		mocks.notes = [
			node(DB, "Services", { database: true }),
			node("entrypage001", "Photos", { parentId: DB, entryOf: DB }),
			node("abcdefghij12", "Shopping"),
		];
		const onSave = vi.fn();
		render(
			<QueryClientProvider client={new QueryClient()}>
				<NotesConfig
					config={{ noteId: DB } as never}
					onSave={onSave}
					onClose={vi.fn()}
				/>
			</QueryClientProvider>,
		);
		await screen.findByRole("option", { name: "Shopping" });
		expect(screen.queryByRole("option", { name: "Services" })).toBeNull();
		expect(screen.queryByRole("option", { name: "Photos" })).toBeNull();
		await userEvent.click(screen.getByRole("button", { name: "Save" }));
		expect(onSave).toHaveBeenCalledWith({ noteId: "abcdefghij12" });
	});
});
