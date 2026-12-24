import type { ItemConfig, StackItemConfig } from "@neo/shared";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderNative } from "@/test/render-native";
import { item, point, summary } from "../test-fixtures";
import {
	buildRequest,
	confirmRows,
	dumpsAfterFiles,
	dumpsOffered,
	initialDraft,
	type RestoreDraft,
} from "./model";
import { WhereStep } from "./steps/WhereStep";
import type { RestoreContext } from "./types";

const api = vi.hoisted(() => ({
	auth: { confirm: { mutate: vi.fn() } },
	totp: { status: { query: vi.fn() } },
	host: { info: { query: vi.fn() } },
	storage: { mounts: { list: { query: vi.fn() } } },
	jobs: { watch: { subscribe: vi.fn() } },
	backups: {
		destination: { query: vi.fn() },
		defaults: { get: { query: vi.fn() } },
		items: {
			defaults: { get: { query: vi.fn() } },
			list: { query: vi.fn() },
			get: { query: vi.fn() },
			summary: { query: vi.fn() },
			runs: { query: vi.fn() },
			points: { query: vi.fn() },
			config: { query: vi.fn() },
			storage: { query: vi.fn() },
			setConfig: { mutate: vi.fn() },
			dumpRestore: { mutate: vi.fn() },
		},
	},
}));
vi.mock("@/lib/trpc", () => ({ trpcClient: api }));

const stack = item({ id: "stack-s1", kind: "stack", name: "shop" });

const ctxOf = (over: Partial<RestoreContext> = {}): RestoreContext => ({
	points: [point({ dumps: ["db"], filesStopped: false })],
	pointsPending: false,
	pointsError: null,
	config: undefined,
	machine: undefined,
	blocker: null,
	overBlock: null,
	pools: ["tank"],
	boxes: [],
	zone: "UTC",
	paths: [],
	...over,
});

const inPlace = (over: Partial<RestoreDraft> = {}): RestoreDraft => ({
	...initialDraft(stack, { pointId: "abcd1234" }),
	mode: "in-place",
	...over,
});

describe("the dumps offered after a whole stack restore in place", () => {
	const ran = point({ dumps: ["db", "cache_db"], filesStopped: false });
	const stopped = point({ dumps: ["db"], filesStopped: true });

	it("are those of a backup taken while the stack ran", () => {
		expect(dumpsOffered(stack, inPlace(), ran)).toEqual(["db", "cache_db"]);
	});

	it("are none when the files were copied with the stack stopped, with no dump, or for a copy or a part", () => {
		expect(dumpsOffered(stack, inPlace(), stopped)).toEqual([]);
		expect(dumpsOffered(stack, inPlace(), point())).toEqual([]);
		expect(dumpsOffered(stack, inPlace({ mode: "copy" }), ran)).toEqual([]);
		expect(
			dumpsOffered(
				stack,
				inPlace({ what: { kind: "volume", name: "pg" } }),
				ran,
			),
		).toEqual([]);
		expect(dumpsOffered(stack, inPlace(), undefined)).toEqual([]);
		expect(
			dumpsOffered(item({ kind: "neo", id: "neo" }), inPlace(), ran),
		).toEqual([]);
	});

	it("are loaded unless the owner turns it off", () => {
		expect(dumpsAfterFiles(stack, inPlace(), ran)).toEqual(["db", "cache_db"]);
		expect(dumpsAfterFiles(stack, inPlace({ loadDumps: false }), ran)).toEqual(
			[],
		);
	});

	it("go into the request, and only then", () => {
		const request = (loadDumps: boolean) =>
			buildRequest(stack, inPlace({ confirm: " shop " }), {
				poolChoice: false,
				loadDumps,
			});
		expect(request(true)).toMatchObject({
			what: { kind: "whole", loadDumps: true },
			where: "in-place",
			confirm: "shop",
		});
		expect(request(false)?.what).toEqual({ kind: "whole" });
		expect(
			buildRequest(stack, inPlace({ mode: "copy" }), {
				poolChoice: false,
				loadDumps: true,
			})?.what,
		).toEqual({ kind: "whole" });
	});

	it("are on the confirm step in words", () => {
		const rows = confirmRows(stack, inPlace(), "today", undefined, ["db"]);
		expect(rows.find(([k]) => k === "Databases")?.[1]).toContain(
			"the dump of db is loaded into the database",
		);
		expect(
			confirmRows(stack, inPlace(), "today").some(([k]) => k === "Databases"),
		).toBe(false);
	});
});

function WhereHarness({ context }: { context: RestoreContext }) {
	const [draft, setDraft] = useState<RestoreDraft>(inPlace());
	return (
		<>
			<WhereStep
				item={stack}
				draft={draft}
				update={(patch) => setDraft((d) => ({ ...d, ...patch }))}
				ctx={context}
			/>
			<output data-testid="load">{String(draft.loadDumps)}</output>
		</>
	);
}

describe("the Where step", () => {
	it("offers to load the database from the dump after the files, on, with the reason", async () => {
		const user = userEvent.setup();
		render(<WhereHarness context={ctxOf()} />);
		const box = screen.getByRole("checkbox", {
			name: /Load the database from the dump after the files/,
		}) as HTMLInputElement;
		expect(box.checked).toBe(true);
		expect(screen.getByTestId("load").textContent).toBe("true");
		expect(
			screen.getByText(/only as good as after a crash/, { exact: false }),
		).toBeTruthy();
		await user.click(box);
		expect(screen.getByTestId("load").textContent).toBe("false");
	});

	it("does not offer it when the stack was stopped for the files, and says so", () => {
		render(
			<WhereHarness
				context={ctxOf({
					points: [point({ dumps: ["db"], filesStopped: true })],
				})}
			/>,
		);
		expect(
			screen.queryByRole("checkbox", { name: /Load the database/ }),
		).toBeNull();
		expect(screen.getByText(/consistent without the dump/)).toBeTruthy();
	});

	it("does not offer it for a backup with no dump", () => {
		render(<WhereHarness context={ctxOf({ points: [point()] })} />);
		expect(
			screen.queryByRole("checkbox", { name: /Load the database/ }),
		).toBeNull();
	});
});

const FEATURES = ["home", "settings", "settings.backups"] as const;

const CONFIG: ItemConfig = {
	kind: "stack",
	stack: "shop",
	volumes: [{ name: "pg", enabled: true, nfs: false }],
	projectDir: true,
	stopDuringBackup: true,
	bindMounts: [],
	dumps: [
		{
			service: "db",
			engine: "postgres",
			enabled: false,
			running: true,
			lastAt: null,
			lastBytes: null,
			lastError: null,
		},
		{
			service: "mail_db",
			engine: "mariadb",
			enabled: true,
			running: false,
			lastAt: Date.UTC(2026, 11, 14, 3, 30),
			lastBytes: 2048,
			lastError: "The dump of mail_db failed: access denied",
		},
	],
};

beforeEach(() => {
	vi.resetAllMocks();
	api.auth.confirm.mutate.mockResolvedValue({ csrfToken: "t" });
	api.totp.status.query.mockResolvedValue({ enabled: false });
	api.host.info.query.mockResolvedValue({ timeZone: "UTC" });
	api.storage.mounts.list.query.mockResolvedValue([]);
	api.jobs.watch.subscribe.mockReturnValue({ unsubscribe: () => {} });
	api.backups.items.list.query.mockResolvedValue([stack]);
	api.backups.items.get.query.mockResolvedValue(stack);
	api.backups.items.summary.query.mockResolvedValue(summary());
	api.backups.items.runs.query.mockResolvedValue([]);
	api.backups.items.points.query.mockResolvedValue([
		point({
			pointId: "old00001",
			snapshotId: "old00001",
			at: Date.UTC(2026, 11, 13),
			dumps: [],
		}),
		point({
			pointId: "new00002",
			snapshotId: "new00002",
			at: Date.UTC(2026, 11, 14, 3, 30),
			dumps: ["mail_db"],
			filesStopped: true,
		}),
	]);
	api.backups.items.config.query.mockResolvedValue(CONFIG);
	api.backups.items.setConfig.mutate.mockImplementation(
		async ({ config }: { config: ItemConfig }) => config,
	);
	api.backups.items.dumpRestore.mutate.mockResolvedValue({ jobId: "job1" });
	api.backups.destination.query.mockResolvedValue({
		kind: "repository",
		mount: "nas",
	});
});

async function openIncluded() {
	const { queryClient } = renderNative("/backups/item/stack-s1/included", {
		device: "desktop",
		features: FEATURES,
	});
	const win = await screen.findByRole("region", { name: "Backups" });
	const section = await within(win).findByTestId("bk-dumps");
	return { win, section, queryClient };
}

describe("Database dumps in What is included", () => {
	it("lists the detected databases with engine, last dump and the sentence of a failure, off by default", async () => {
		const { section } = await openIncluded();
		const rows = within(section).getAllByText(/Postgres|MariaDB/);
		expect(rows).toHaveLength(2);
		expect(within(section).getByText(/No dump yet/)).toBeTruthy();
		expect(within(section).getByText(/Last dump: 2 kB/)).toBeTruthy();
		expect(within(section).getByText(/not running now/)).toBeTruthy();
		expect(
			within(section).getByText("The dump of mail_db failed: access denied"),
		).toBeTruthy();
		const db = within(section).getByRole("switch", {
			name: "Dump the database of db",
		}) as HTMLInputElement;
		expect(db.checked).toBe(false);
	});

	it("saves a switch as part of the configuration and keeps the rest", async () => {
		const user = userEvent.setup();
		const { section } = await openIncluded();
		await user.click(
			within(section).getByRole("switch", { name: "Dump the database of db" }),
		);
		await waitFor(() =>
			expect(api.backups.items.setConfig.mutate).toHaveBeenCalled(),
		);
		const sent = api.backups.items.setConfig.mutate.mock.calls[0]?.[0] as {
			id: string;
			config: StackItemConfig & { kind: "stack" };
		};
		expect(sent.id).toBe("stack-s1");
		expect(sent.config.volumes).toEqual(
			CONFIG.kind === "stack" ? CONFIG.volumes : [],
		);
		expect(sent.config.dumps?.map((d) => [d.service, d.enabled])).toEqual([
			["db", true],
			["mail_db", true],
		]);
	});

	it("never shows or asks for a password", async () => {
		const { win } = await openIncluded();
		expect(within(win).queryByLabelText(/password/i)).toBeNull();
		expect(within(win).getByText(/neod never sees a password/)).toBeTruthy();
	});
});

describe("the dump restore sheet", () => {
	async function openSheet() {
		const user = userEvent.setup();
		const { section, queryClient } = await openIncluded();
		await user.click(
			within(section).getByRole("button", {
				name: "Restore the dump of mail_db",
			}),
		);
		const dialog = await screen.findByRole("dialog", {
			name: /Restore the database of mail_db/,
		});
		return { user, dialog, queryClient };
	}

	it("lists only the backups that hold the dump and starts on the newest", async () => {
		const { dialog } = await openSheet();
		const radios = await within(dialog).findAllByRole("radio");
		const points = radios.filter(
			(r) => (r as HTMLInputElement).name === "bk-dump-point",
		);
		expect(points).toHaveLength(1);
		expect((points[0] as HTMLInputElement).checked).toBe(true);
		expect(
			within(dialog).getByText(/shop was stopped for the files/),
		).toBeTruthy();
	});

	it("as a file is the default, changes nothing and sends no confirmation", async () => {
		const { user, dialog } = await openSheet();
		await within(dialog).findByText(/Nothing that exists now is changed/);
		await user.click(
			within(dialog).getByRole("button", { name: "Restore as a file" }),
		);
		await waitFor(() =>
			expect(api.backups.items.dumpRestore.mutate).toHaveBeenCalledWith({
				id: "stack-s1",
				pointId: "new00002",
				service: "mail_db",
				mode: "file",
			}),
		);
	});

	it("loading says what it replaces and needs the service's name typed", async () => {
		const { user, dialog } = await openSheet();
		await user.click(
			await within(dialog).findByRole("radio", {
				name: /Load into the database/,
			}),
		);
		expect(
			within(dialog).getByText(
				/The other services of shop are stopped meanwhile/,
			),
		).toBeTruthy();
		expect(within(dialog).getByText(/Nothing is kept aside/)).toBeTruthy();
		const go = within(dialog).getByRole("button", {
			name: "Load into the database",
		});
		expect(go.getAttribute("aria-disabled")).toBe("true");
		const input = within(dialog).getByLabelText("Type mail_db to confirm");
		await user.type(input, "mail_d");
		expect(go.getAttribute("aria-disabled")).toBe("true");
		await user.type(input, "b");
		const ready = within(dialog).getByRole("button", {
			name: "Load into the database",
		}) as HTMLButtonElement;
		expect(ready.getAttribute("aria-disabled")).not.toBe("true");
		await user.click(ready);
		await waitFor(() =>
			expect(api.backups.items.dumpRestore.mutate).toHaveBeenCalledWith({
				id: "stack-s1",
				pointId: "new00002",
				service: "mail_db",
				mode: "load",
				confirm: "mail_db",
			}),
		);
	});

	it("keeps its backup when the list is read again, and takes no other when that one is gone", async () => {
		const chosen = point({
			pointId: "new00002",
			at: Date.UTC(2026, 11, 14, 3, 30),
			dumps: ["mail_db"],
		});
		const newer = point({
			pointId: "newer003",
			at: Date.UTC(2026, 11, 15),
			dumps: ["mail_db"],
		});
		api.backups.items.points.query.mockResolvedValue([chosen]);
		const { user, dialog, queryClient } = await openSheet();
		await within(dialog).findByRole("button", { name: "Restore as a file" });
		const radios = () =>
			(within(dialog).queryAllByRole("radio") as HTMLInputElement[]).filter(
				(r) => r.name === "bk-dump-point",
			);
		await waitFor(() => expect(radios()).toHaveLength(1));
		api.backups.items.points.query.mockResolvedValue([newer, chosen]);
		await queryClient.invalidateQueries();
		await waitFor(() => expect(radios()).toHaveLength(2));
		expect(radios().map((r) => r.checked)).toEqual([false, true]);

		api.backups.items.points.query.mockResolvedValue([newer]);
		await queryClient.invalidateQueries();
		expect(
			await within(dialog).findByText(
				"The backup you had chosen is not there any more",
			),
		).toBeTruthy();
		expect(radios().map((r) => r.checked)).toEqual([false]);
		const go = () =>
			within(dialog).getByRole("button", { name: "Restore as a file" });
		expect(go().getAttribute("aria-disabled")).toBe("true");
		await user.click(radios()[0] as HTMLElement);
		await user.click(go());
		await waitFor(() =>
			expect(api.backups.items.dumpRestore.mutate).toHaveBeenCalledWith(
				expect.objectContaining({ pointId: "newer003" }),
			),
		);
	});

	it("tells when no backup holds the dump", async () => {
		api.backups.items.points.query.mockResolvedValue([point({ dumps: [] })]);
		const user = userEvent.setup();
		const { section } = await openIncluded();
		await user.click(
			within(section).getByRole("button", { name: "Restore the dump of db" }),
		);
		const dialog = await screen.findByRole("dialog", {
			name: /Restore the database of db/,
		});
		expect(
			await within(dialog).findByText(/No backup holds this dump yet/),
		).toBeTruthy();
	});

	it("shows the server's sentence when the start is refused", async () => {
		api.backups.items.dumpRestore.mutate.mockRejectedValue(
			new Error("That backup holds no dump of mail_db"),
		);
		const { user, dialog } = await openSheet();
		await user.click(
			await within(dialog).findByRole("button", { name: "Restore as a file" }),
		);
		expect(
			await within(dialog).findByText(/That backup holds no dump of mail_db/),
		).toBeTruthy();
	});
});
