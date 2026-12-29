import type {
	JobView,
	MachinePlaceView,
	StackDataItem,
	StackDataView,
	StackDetail,
} from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "@/components/ui/toast";
import { trpcError } from "@/test/errors";
import { DataCard } from "./DataCard";
import { MOVE_HASH } from "./queries";

const mocks = vi.hoisted(() => ({
	get: vi.fn(),
	move: vi.fn(),
	deleteCopy: vi.fn(),
	endMove: vi.fn(),
	useOther: vi.fn(),
	cancel: vi.fn(),
	watch: vi.fn(),
	navigate: vi.fn(),
	hash: { value: "" },
}));

vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		stacks: {
			data: {
				get: { query: mocks.get },
				move: { mutate: mocks.move },
				deleteCopy: { mutate: mocks.deleteCopy },
				endMove: { mutate: mocks.endMove },
				useOther: { mutate: mocks.useOther },
			},
		},
		jobs: {
			cancel: { mutate: mocks.cancel },
			watch: { subscribe: mocks.watch },
		},
		host: { info: { query: vi.fn().mockResolvedValue({ timeZone: "UTC" }) } },
	},
}));
vi.mock("@tanstack/react-router", async (original) => ({
	...(await original<typeof import("@tanstack/react-router")>()),
	useNavigate: () => mocks.navigate,
	useRouterState: ({
		select,
	}: {
		select: (s: { location: { hash: string } }) => unknown;
	}) => select({ location: { hash: mocks.hash.value } }),
}));

const GB = 1000 ** 3;
const JOB = "abcdefghijkl";
const place = (over: Partial<MachinePlaceView>): MachinePlaceView => ({
	place: "system",
	name: "System disk",
	ready: true,
	totalBytes: 900 * GB,
	freeBytes: 500 * GB,
	...over,
});
const FILMS = place({ place: "disk1", name: "Films", freeBytes: 600 * GB });
const DATA: StackDataItem = {
	id: "vol-db-00000001",
	kind: "volume",
	name: "db",
	place: "system",
	placeName: "System disk",
	gone: false,
	uses: [{ service: "web", target: "/db" }],
	home: true,
	bytes: 40 * GB,
};
const FILES: StackDataItem = {
	...DATA,
	id: "dir-files-00000002",
	kind: "folder",
	name: "./files",
	bytes: null,
};
const view = (over: Partial<StackDataView> = {}): StackDataView => ({
	place: "system",
	places: [place({}), FILMS],
	items: [DATA, FILES],
	fixed: [
		{ kind: "folder", name: "/srv/films", reason: "You keep this folder." },
	],
	old: [],
	running: true,
	jobId: null,
	blocked: null,
	openMove: false,
	comparing: null,
	placeGone: false,
	away: null,
	other: null,
	...over,
});
const OLD: StackDataView["old"][number] = {
	id: "aaaaaaaaaaaa",
	name: "db",
	place: "system",
	placeName: "System disk",
	bytes: 40 * GB,
	at: 1_800_000_000_000,
	why: "moved",
	ran: null,
	gone: false,
	last: false,
	held: null,
};
const job = (over: Partial<JobView> = {}): JobView => ({
	id: JOB,
	kind: "stack.data-move",
	state: "running",
	progress: 40,
	message: "Copying: 4 GB of 10 GB",
	steps: [{ label: "Copy the data to Films", state: "running" }],
	target: "shop",
	createdAt: 1,
	updatedAt: 2,
	result: null,
	...over,
});
let onData: ((view: JobView) => void) | undefined;

const show = () =>
	render(
		<QueryClientProvider
			client={
				new QueryClient({
					defaultOptions: {
						queries: { retry: false },
						mutations: { retry: false },
					},
				})
			}
		>
			<ToastProvider>
				<DataCard stack={{ name: "shop" } as StackDetail} />
			</ToastProvider>
		</QueryClientProvider>,
	);
async function open() {
	const user = userEvent.setup();
	show();
	await user.click(await screen.findByRole("button", { name: "Move data…" }));
	return { user, dialog: await screen.findByRole("dialog") };
}
const go = (dialog: HTMLElement) =>
	within(dialog).getByRole("button", { name: "Move data" });
const reason = (button: HTMLElement) =>
	document.getElementById(button.getAttribute("aria-describedby") ?? "")
		?.textContent;

beforeEach(() => {
	onData = undefined;
	mocks.hash.value = "";
	mocks.get.mockReset().mockResolvedValue(view());
	mocks.move.mockReset().mockResolvedValue({ jobId: JOB });
	mocks.deleteCopy.mockReset().mockResolvedValue({ jobId: JOB });
	mocks.cancel.mockReset().mockResolvedValue({ ok: true });
	mocks.navigate.mockReset();
	mocks.watch.mockReset().mockImplementation((_input, handlers) => {
		onData = handlers.onData;
		return { unsubscribe: () => {} };
	});
});

describe("the card", () => {
	it("is not there without a data disk", async () => {
		mocks.get.mockResolvedValue(view({ places: [place({})] }));
		const { container } = show();
		await waitFor(() => expect(mocks.get).toHaveBeenCalled());
		expect(container.querySelector(".card")).toBeNull();
	});

	it("says where the data lies, and where later data goes when that is another disk", async () => {
		mocks.get.mockResolvedValue(
			view({ items: [{ ...DATA, place: "disk1" }, FILES] }),
		);
		show();
		expect(await screen.findByText("Films and System disk")).toBeTruthy();
		expect(screen.getByText("New data goes to System disk")).toBeTruthy();
	});

	it("deletes an old copy after asking, and says what the app keeps", async () => {
		mocks.get.mockResolvedValue(view({ old: [OLD] }));
		const user = userEvent.setup();
		show();
		expect(await screen.findByText("Old copy of db")).toBeTruthy();
		expect(screen.getByText(/^System disk · .*40.* GB · moved /)).toBeTruthy();
		await user.click(
			screen.getByRole("button", { name: "Delete the old copy of db" }),
		);
		expect(mocks.deleteCopy).not.toHaveBeenCalled();
		const dialog = await screen.findByRole("dialog");
		expect(dialog.textContent).toContain("the data it uses now stays");
		await user.click(
			within(dialog).getByRole("button", { name: "Delete the old copy" }),
		);
		expect(mocks.deleteCopy).toHaveBeenCalledWith({ id: OLD.id });
		expect(await screen.findByText("Deleting…")).toBeTruthy();
	});

	it("says of a copy of an ended move that neod does not know which copy is the newer one", async () => {
		mocks.get.mockResolvedValue(
			view({
				old: [{ ...OLD, why: "tried", place: "disk1", placeName: "Films" }],
			}),
		);
		const user = userEvent.setup();
		show();
		expect(await screen.findByText("Second copy of db")).toBeTruthy();
		await user.click(
			screen.getByRole("button", { name: "Delete the second copy of db" }),
		);
		const dialog = await screen.findByRole("dialog");
		expect(dialog.textContent).toContain(
			"neod does not know which copy is the newer one. Look at the app first",
		);
		await user.click(
			within(dialog).getByRole("button", { name: "Delete the second copy" }),
		);
		expect(mocks.deleteCopy).toHaveBeenCalledWith({ id: OLD.id });
	});

	it("says that the data is on a disk neod does not have any more, and does not call the new one its place", async () => {
		const blocked =
			"The data of shop is not at hand: Another disk is at the place disk1 now.";
		mocks.get.mockResolvedValue(
			view({
				place: "disk1",
				placeGone: true,
				items: [{ ...DATA, place: "disk1", placeName: "Disk 1", gone: true }],
				blocked,
			}),
		);
		show();
		expect(
			await screen.findByText("on a disk neod does not know any more"),
		).toBeTruthy();
		expect(screen.getAllByText(blocked).length).toBeGreaterThan(0);
		expect(screen.queryByText("Films")).toBeNull();
	});

	it("lets the place of new data be chosen again when its disk is gone", async () => {
		mocks.get.mockResolvedValue(
			view({ place: "disk1", placeGone: true, items: [] }),
		);
		mocks.move.mockResolvedValue({ jobId: null });
		const { user, dialog } = await open();
		await user.selectOptions(within(dialog).getByRole("combobox"), "disk1");
		await user.click(go(dialog));
		expect(mocks.move).toHaveBeenCalledWith(
			expect.objectContaining({ to: "disk1" }),
		);
	});

	it("opens the dialog when a container's menu led here, once", async () => {
		mocks.hash.value = MOVE_HASH;
		show();
		expect((await screen.findByRole("dialog")).textContent).toContain(
			"This moves the data of the whole app, for all of its containers",
		);
		expect(mocks.navigate).toHaveBeenCalledWith(
			expect.objectContaining({ hash: "", replace: true }),
		);
	});
});

describe("Move data", () => {
	it("asks for the word to stop an app that runs, then moves all of it", async () => {
		const { user, dialog } = await open();
		expect(reason(go(dialog))).toContain("shop has to stop for this");
		await user.click(within(dialog).getByText("Stop shop for this"));
		await user.click(go(dialog));
		expect(mocks.move).toHaveBeenCalledWith({
			name: "shop",
			to: "disk1",
			stop: true,
			opId: expect.any(String),
		});
		await waitFor(() => expect(onData).toBeDefined());
		act(() => onData?.(job()));
		expect(within(dialog).getByText("Copy the data to Films")).toBeTruthy();
		act(() =>
			onData?.(job({ state: "succeeded", message: "Done. It stays." })),
		);
		expect(await within(dialog).findByText("The data was moved")).toBeTruthy();
	});

	it("moves single pieces, and says why the rest stays", async () => {
		mocks.get.mockResolvedValue(view({ running: false }));
		const { user, dialog } = await open();
		await user.click(within(dialog).getByText("More"));
		expect(within(dialog).getByText("You keep this folder.")).toBeTruthy();
		await user.click(within(dialog).getByLabelText(/^db/));
		await user.click(go(dialog));
		expect(mocks.move).toHaveBeenCalledWith(
			expect.objectContaining({ items: [FILES.id], stop: false }),
		);
	});

	it("offers no disk that is away, and none that is too small", async () => {
		mocks.get.mockResolvedValue(
			view({ places: [place({}), { ...FILMS, ready: false }] }),
		);
		const { dialog } = await open();
		expect(reason(go(dialog))).toContain("no other disk that is connected");
	});

	it("says it when there is not enough room", async () => {
		mocks.get.mockResolvedValue(
			view({ places: [place({}), { ...FILMS, freeBytes: GB }] }),
		);
		const { dialog } = await open();
		expect(reason(go(dialog))).toContain("Films has not enough room");
	});

	it("shows a refusal and a failure in words, and can be tried again", async () => {
		mocks.get.mockResolvedValue(view({ running: false }));
		mocks.move.mockRejectedValueOnce(
			trpcError("The container x uses this data too", "CONFLICT"),
		);
		// a job of its own: the watch of one is shared, also with the test before
		mocks.move.mockResolvedValue({ jobId: "bbbbbbbbbbbb" });
		const { user, dialog } = await open();
		await user.click(go(dialog));
		expect(
			await within(dialog).findByText("The container x uses this data too"),
		).toBeTruthy();
		await user.click(go(dialog));
		await waitFor(() => expect(onData).toBeDefined());
		act(() =>
			onData?.(job({ state: "failed", message: "There is not enough room" })),
		);
		expect(
			await within(dialog).findByText("The data was not moved"),
		).toBeTruthy();
		expect(
			within(dialog).getByRole("button", { name: "Try again" }),
		).toBeTruthy();
	});

	it("shows a move that runs already, and can stop it", async () => {
		mocks.get.mockResolvedValue(view({ jobId: JOB }));
		const user = userEvent.setup();
		show();
		await user.click(
			await screen.findByRole("button", { name: "Show the move" }),
		);
		const dialog = await screen.findByRole("dialog");
		await user.click(
			within(dialog).getByRole("button", { name: "Stop the move" }),
		);
		expect(mocks.cancel).toHaveBeenCalledWith({ id: JOB });
	});

	it("an app without data yet: only the disk for later is set", async () => {
		mocks.get.mockResolvedValue(view({ items: [], fixed: [] }));
		mocks.move.mockResolvedValue({ jobId: null });
		const { user, dialog } = await open();
		await user.click(go(dialog));
		expect(
			await within(dialog).findByText("New data of shop goes to Films."),
		).toBeTruthy();
	});
});

describe("a copy on a disk neod does not know any more", () => {
	it("is only taken off the list, without a job", async () => {
		mocks.deleteCopy.mockResolvedValue({ jobId: null });
		mocks.get.mockResolvedValue(
			view({
				old: [{ ...OLD, place: "disk1", placeName: "Films", gone: true }],
			}),
		);
		const user = userEvent.setup();
		show();
		expect(
			await screen.findByText(/on a disk neod does not know/),
		).toBeTruthy();
		await user.click(
			screen.getByRole("button", { name: "Take the copy of db off the list" }),
		);
		const dialog = await screen.findByRole("dialog");
		expect(dialog.textContent).toContain("What is on that disk stays there");
		await user.click(
			within(dialog).getByRole("button", { name: "Take off the list" }),
		);
		expect(mocks.deleteCopy).toHaveBeenCalledWith({ id: OLD.id });
		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
		expect(screen.queryByText("Deleting…")).toBeNull();
	});
});

it("data the compose file does not name now is shown with that", async () => {
	mocks.get.mockResolvedValue(
		view({ items: [DATA, { ...FILES, place: "disk1", uses: [] }] }),
	);
	show();
	expect(
		await screen.findByText(/the compose file does not use it now/),
	).toBeTruthy();
	expect(screen.getByText("./files")).toBeTruthy();
});

it.each([
	["unused", "Unused copy of", "The app never wrote here"],
	["tried", "Second copy of", "does not know which copy is the newer one"],
	["unfinished", "Unfinished copy of", "a part of the data at most"],
] as const)(
	"a copy that is %s has its own words",
	async (why, title, words) => {
		mocks.get.mockResolvedValue(view({ old: [{ ...OLD, why, last: true }] }));
		const user = userEvent.setup();
		show();
		expect(await screen.findByText(new RegExp(title))).toBeTruthy();
		await user.click(
			screen.getByRole("button", { name: /^Delete the .* copy of db$/ }),
		);
		const dialog = await screen.findByRole("dialog");
		expect(dialog.textContent).toContain(words);
		expect(dialog.textContent).not.toContain("only copy");
		expect(dialog.textContent).toContain("the last copy you can reach");
	},
);

it.each([
	[
		"here",
		"this copy may be the newer one",
		"may hold what the app wrote last",
	],
	["inUse", "this copy is likely the older one", "ran on the copy it uses now"],
] as const)(
	"after a move that was ended it says where the app ran (%s), on the tab and before the copy is deleted",
	async (ran, line, words) => {
		mocks.get.mockResolvedValue(view({ old: [{ ...OLD, why: "tried", ran }] }));
		const user = userEvent.setup();
		show();
		expect(await screen.findByText(new RegExp(line))).toBeTruthy();
		await user.click(
			screen.getByRole("button", { name: "Delete the second copy of db" }),
		);
		const dialog = await screen.findByRole("dialog");
		expect(dialog.textContent).toContain(words);
		expect(dialog.textContent).toContain("Look at the app first");
		expect(dialog.textContent).not.toContain("does not know which copy");
		expect(dialog.textContent).not.toContain("ended before it was over");
	},
);

it.each([
	[true, "older than the data the app waits for", "is older"],
	[false, "which may be older", "neod does not know whether"],
] as const)(
	"an app that waits for its disk says why, and can go on with the other copy (known to be older: %s)",
	async (older, line, words) => {
		mocks.useOther.mockResolvedValue({ place: "System disk" });
		mocks.get.mockResolvedValue(
			view({
				place: "disk1",
				items: [{ ...DATA, place: "disk1", placeName: "Films" }],
				running: false,
				away: "Films (disk1) is not connected",
				other: { placeName: "System disk", at: OLD.at, older, skipped: null },
			}),
		);
		const user = userEvent.setup();
		show();
		expect(
			await screen.findByText(/Films \(disk1\) is not connected/),
		).toBeTruthy();
		expect(screen.getByText(new RegExp(line))).toBeTruthy();
		await user.click(screen.getByRole("button", { name: "Go on with it…" }));
		const dialog = await screen.findByRole("dialog");
		expect(dialog.textContent).toContain(words);
		expect(dialog.textContent).toContain("Nothing is deleted");
		expect(dialog.textContent).toContain("There is no way back");
		await user.click(
			within(dialog).getByRole("button", { name: "Use the other copy" }),
		);
		expect(mocks.useOther).toHaveBeenCalledTimes(1);
		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
	},
);

it("a copy nobody can tell the age of is said to be perhaps the newer one", async () => {
	mocks.get.mockResolvedValue(view({ old: [{ ...OLD, why: "tried" }] }));
	show();
	expect(
		await screen.findByText(/this copy may be the newer one/),
	).toBeTruthy();
});

it("an open move can be ended: nothing is deleted, and both places are named", async () => {
	mocks.endMove.mockResolvedValue({
		uses: ["System disk"],
		listed: ["Films"],
	});
	mocks.get.mockResolvedValue(
		view({ openMove: true, blocked: "A move was not finished." }),
	);
	const user = userEvent.setup();
	show();
	await user.click(
		await screen.findByRole("button", { name: "End the open move…" }),
	);
	const dialog = await screen.findByRole("dialog");
	expect(dialog.textContent).toContain("Nothing is deleted");
	await user.click(
		within(dialog).getByRole("button", { name: "End the open move" }),
	);
	expect(mocks.endMove).toHaveBeenCalledWith({ name: "shop" });
	expect(
		await screen.findByText(/uses System disk; on the list: Films/),
	).toBeTruthy();
});

it("a comparison after a cut shows how far it is, and ending the move says what happens then", async () => {
	mocks.get.mockResolvedValue(
		view({
			openMove: true,
			blocked: "neod compares both copies.",
			comparing: { percent: 43 },
		}),
	);
	show();
	expect(await screen.findByText("43 % compared")).toBeTruthy();
	await userEvent
		.setup()
		.click(screen.getByRole("button", { name: "End the open move…" }));
	const dialog = await screen.findByRole("dialog");
	expect(dialog.textContent).toContain("shop goes back to its old place");
});

it("a copy that may be newer and is not taken is named, also before the owner says yes", async () => {
	const skipped = "The copy of db on Films may be newer";
	mocks.get.mockResolvedValue(
		view({
			running: false,
			away: "Games is not connected",
			other: {
				placeName: "System disk",
				at: 1_800_000_000_000,
				older: true,
				skipped,
			},
		}),
	);
	show();
	expect(await screen.findByText(skipped)).toBeTruthy();
	await userEvent
		.setup()
		.click(screen.getByRole("button", { name: "Go on with it…" }));
	expect((await screen.findByRole("dialog")).textContent).toContain(skipped);
});

it("a copy neod holds back cannot be deleted, and the reason is there", async () => {
	mocks.get.mockResolvedValue(
		view({ old: [{ ...OLD, held: "neod cannot show that it is whole" }] }),
	);
	show();
	const button = await screen.findByRole("button", {
		name: /Delete the old copy of db/,
	});
	await userEvent.setup().click(button);
	expect(screen.queryByRole("dialog")).toBeNull();
	expect(document.body.textContent).toContain("cannot show");
});
