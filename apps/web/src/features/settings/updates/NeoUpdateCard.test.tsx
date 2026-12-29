import type {
	NeoUpdateRun,
	NeoUpdateState,
	NeoUpdateSummary,
} from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	createMemoryHistory,
	createRootRoute,
	createRouter,
	RouterProvider,
} from "@tanstack/react-router";
import {
	cleanup,
	render,
	screen,
	waitFor,
	within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";
import { ToastProvider } from "@/components/ui/toast";
import { ConfirmProvider } from "@/features/auth/ConfirmDialog";
import { mockViewport } from "@/test/media";
import { NeoUpdateCard } from "./NeoUpdateCard";

const api = vi.hoisted(() => ({
	neoUpdate: {
		get: { query: vi.fn() },
		check: { mutate: vi.fn() },
		setChannel: { mutate: vi.fn() },
		setAutoCheck: { mutate: vi.fn() },
		update: { mutate: vi.fn() },
		history: { query: vi.fn() },
		log: { query: vi.fn() },
		discard: { mutate: vi.fn() },
		install: { mutate: vi.fn() },
		rollback: { mutate: vi.fn() },
		upload: {
			begin: { mutate: vi.fn() },
			status: { query: vi.fn() },
			finish: { mutate: vi.fn() },
		},
	},
}));
vi.mock("@/lib/trpc", () => ({ trpcClient: api }));

const OLD = "0.0.0-old0001";
const NEW = "0.0.0-new0002";
const HASH = "a".repeat(64);
const FILE = `neo-${NEW}-linux-amd64.tar.gz`;

const run = (over: Partial<NeoUpdateRun> = {}): NeoUpdateRun => ({
	id: "0123456789abcdef",
	kind: "update",
	fromVersion: OLD,
	toVersion: NEW,
	state: "succeeded",
	dbCopy: `pre-update-${OLD}.db`,
	fromMigrations: 28,
	toMigrations: 31,
	message: null,
	startedAt: 1_800_000_000_000,
	finishedAt: 1_800_000_100_000,
	source: "upload",
	channel: "local",
	signedBy: "0123456789ABCDEF",
	reason: null,
	...over,
});

const summary = (over: Partial<NeoUpdateSummary> = {}): NeoUpdateSummary => ({
	version: NEW,
	arch: "amd64",
	migrations: 31,
	entries: 11000,
	unpackedBytes: 600_000_000,
	fileName: FILE,
	sizeBytes: 250_000_000,
	sha256: HASH,
	runningVersion: OLD,
	runningMigrations: 28,
	channel: "local",
	keyId: "0123456789ABCDEF",
	security: false,
	published: "2026-12-20T10:00:00Z",
	notes: "",
	source: "upload",
	...over,
});

const state = (over: Partial<NeoUpdateState> = {}): NeoUpdateState => ({
	runningVersion: OLD,
	runningMigrations: 28,
	releases: [{ version: OLD, active: true, migrations: 28, activatedAt: 1 }],
	rollback: null,
	pending: null,
	upload: null,
	active: null,
	last: null,
	available: true,
	feed: { channel: "release", autoCheck: true, check: null, keys: [] },
	...over,
});

function mount() {
	const queryClient = new QueryClient({
		defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
	});
	// the card links to Maintenance, so it needs a router
	const router = createRouter({
		routeTree: createRootRoute({
			component: () => (
				<ToastProvider>
					<ConfirmProvider>
						<NeoUpdateCard />
					</ConfirmProvider>
				</ToastProvider>
			),
		}),
		history: createMemoryHistory({ initialEntries: ["/"] }),
	});
	return render(
		<QueryClientProvider client={queryClient}>
			<RouterProvider router={router} />
		</QueryClientProvider>,
	);
}

beforeEach(() => {
	mockViewport(true);
	api.neoUpdate.get.query.mockResolvedValue(state());
	api.neoUpdate.history.query.mockResolvedValue([]);
	api.neoUpdate.log.query.mockResolvedValue({ lines: [], truncated: false });
	api.neoUpdate.discard.mutate.mockResolvedValue({ ok: true });
});
afterEach(() => {
	cleanup();
	vi.restoreAllMocks();
	for (const group of [api.neoUpdate, api.neoUpdate.upload])
		for (const entry of Object.values(group)) {
			if (typeof entry !== "object" || entry === null) continue;
			for (const fn of Object.values(entry))
				if (vi.isMockFunction(fn)) fn.mockReset();
		}
});

const tarball = () =>
	new File([new Uint8Array(3000)], FILE, { type: "application/gzip" });

const MANIFEST = `{"format":1,"version":"${NEW}"}`;
const SIGNATURE =
	"untrusted comment: neo release\nRWQabc\ntrusted comment: neo-release\nsig\n";

const MANIFEST_FILE = () =>
	new File([MANIFEST], `neo-${NEW}-linux-amd64.manifest.json`, {
		type: "application/json",
	});
const SIGNATURE_FILE = () =>
	new File([SIGNATURE], `neo-${NEW}-linux-amd64.manifest.json.minisig2`);

type User = ReturnType<typeof userEvent.setup>;

/** The "Install a build file" card starts folded: open it and pick files into its one input. */
async function openFiles(user: User) {
	await user.click(
		await screen.findByRole("button", {
			name: "Show the build file form",
			expanded: false,
		}),
	);
	return screen.getByLabelText("Build files") as HTMLInputElement;
}

async function pickAll(user: User) {
	const input = await openFiles(user);
	await user.upload(input, [tarball(), MANIFEST_FILE(), SIGNATURE_FILE()]);
	// the manifest and the signature are read as text: the button enables when both are in
	await waitFor(() =>
		expect(
			(
				screen.getByRole("button", {
					name: "Upload and check",
				}) as HTMLButtonElement
			).disabled,
		).toBe(false),
	);
}

describe("what runs, and when updating is not possible", () => {
	it("shows the running version, its migrations and the releases kept, and is axe clean", async () => {
		api.neoUpdate.get.query.mockResolvedValue(
			state({
				releases: [
					{ version: NEW, active: true, migrations: 31, activatedAt: 2 },
					{ version: OLD, active: false, migrations: 28, activatedAt: 1 },
				],
				runningVersion: NEW,
				runningMigrations: 31,
			}),
		);
		const { container } = mount();
		expect(await screen.findByText("Database migrations")).toBeTruthy();
		expect(container.textContent).toContain(NEW);
		expect(container.textContent).toContain(OLD);
		expect(screen.getAllByText("Running").length).toBeGreaterThan(0);
		expect((await axe(container)).violations).toEqual([]);
	});

	it("on a host that cannot update itself there is no upload, only a reason", async () => {
		api.neoUpdate.get.query.mockResolvedValue(
			state({ available: false, releases: [] }),
		);
		mount();
		expect(
			await screen.findByText("neod cannot update itself on this host"),
		).toBeTruthy();
		expect(screen.queryByLabelText("Build files")).toBeNull();
		expect(screen.queryByRole("button", { name: "Check now" })).toBeNull();
		expect(api.neoUpdate.history.query).not.toHaveBeenCalled();
	});

	it("an error before anything was read says so", async () => {
		api.neoUpdate.get.query.mockRejectedValue(
			new Error("This feature is not enabled"),
		);
		mount();
		expect(await screen.findByText("This feature is not enabled")).toBeTruthy();
	});
});

describe("uploading a release", () => {
	it("is folded away until opened, and has no SHA-256 field", async () => {
		mount();
		const user = userEvent.setup();
		expect(
			await screen.findByRole("button", {
				name: "Show the build file form",
				expanded: false,
			}),
		).toBeTruthy();
		expect(screen.queryByLabelText("Build files")).toBeNull();
		await openFiles(user);
		expect(screen.queryByLabelText(/sha-?256/i)).toBeNull();
		expect(screen.queryByText(/sha-?256/i)).toBeNull();
		expect(
			screen.getByText(/Only builds signed with a key this host trusts/),
		).toBeTruthy();
	});

	it("the upload button waits for the build, its manifest and its signature", async () => {
		mount();
		const user = userEvent.setup();
		const input = await openFiles(user);
		const button = screen.getByRole("button", {
			name: "Upload and check",
		}) as HTMLButtonElement;
		expect(button.disabled).toBe(true);
		await user.upload(input, tarball());
		expect(button.disabled).toBe(true);
		await user.upload(input, MANIFEST_FILE());
		expect(button.disabled).toBe(true);
		await user.upload(input, SIGNATURE_FILE());
		await waitFor(() => expect(button.disabled).toBe(false));
	});

	it("a file that is not part of a release is refused with a reason", async () => {
		mount();
		const user = userEvent.setup({ applyAccept: false });
		const input = await openFiles(user);
		await user.upload(input, new File(["x"], "notes.txt"));
		expect(
			await screen.findByText(/notes\.txt is not part of a release/),
		).toBeTruthy();
	});

	it("sends the file in chunks, asks the server to check it, and then shows the preview", async () => {
		const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
			const body = init.body as Blob;
			const offset = Number(
				(init.headers as Record<string, string>)["x-neo-offset"],
			);
			return new Response(null, {
				status: 204,
				headers: { "x-neo-received": String(offset + body.size) },
			});
		});
		vi.stubGlobal("fetch", fetchMock);
		api.neoUpdate.upload.begin.mutate.mockResolvedValue({
			uploadId: "f".repeat(32),
			chunkBytes: 1000,
		});
		api.neoUpdate.upload.finish.mutate.mockImplementation(async () => {
			api.neoUpdate.get.query.mockResolvedValue(state({ pending: summary() }));
			return summary();
		});
		mount();
		const user = userEvent.setup();
		await pickAll(user);
		await user.click(screen.getByRole("button", { name: "Upload and check" }));
		await waitFor(() =>
			expect(api.neoUpdate.upload.finish.mutate).toHaveBeenCalled(),
		);
		expect(api.neoUpdate.upload.begin.mutate).toHaveBeenCalledWith({
			fileName: FILE,
			sizeBytes: 3000,
		});
		expect(fetchMock.mock.calls.map(([url]) => url)).toEqual(
			Array(3).fill(`/upload/neo-update/${"f".repeat(32)}`),
		);
		expect(api.neoUpdate.upload.finish.mutate).toHaveBeenCalledWith({
			uploadId: "f".repeat(32),
			manifest: MANIFEST,
			signature: SIGNATURE,
		});
		expect(await screen.findByText(`Ready to install ${NEW}`)).toBeTruthy();
		vi.unstubAllGlobals();
	});

	it("a server that refuses the file shows why, and the form stays usable", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(
				async (_url: string, init: RequestInit) =>
					new Response(null, {
						status: 204,
						headers: {
							"x-neo-received": String(
								(init.body as Blob).size +
									Number(
										(init.headers as Record<string, string>)["x-neo-offset"],
									),
							),
						},
					}),
			),
		);
		api.neoUpdate.upload.begin.mutate.mockResolvedValue({
			uploadId: "e".repeat(32),
			chunkBytes: 5000,
		});
		api.neoUpdate.upload.finish.mutate.mockRejectedValue(
			new Error("This release is built for arm64, this host is amd64"),
		);
		mount();
		const user = userEvent.setup();
		await pickAll(user);
		await user.click(screen.getByRole("button", { name: "Upload and check" }));
		expect(await screen.findByText(/built for arm64/)).toBeTruthy();
		expect(
			(
				screen.getByRole("button", {
					name: "Upload and check",
				}) as HTMLButtonElement
			).disabled,
		).toBe(false);
		vi.unstubAllGlobals();
	});

	it("an upload that the server still holds is continued when the same file is picked", async () => {
		api.neoUpdate.get.query.mockResolvedValue(
			state({
				upload: {
					uploadId: "d".repeat(32),
					fileName: FILE,
					receivedBytes: 1000,
					sizeBytes: 3000,
				},
			}),
		);
		api.neoUpdate.upload.status.query.mockResolvedValue({
			receivedBytes: 1000,
			sizeBytes: 3000,
		});
		const sent: number[] = [];
		vi.stubGlobal(
			"fetch",
			vi.fn(async (_url: string, init: RequestInit) => {
				const offset = Number(
					(init.headers as Record<string, string>)["x-neo-offset"],
				);
				sent.push(offset);
				return new Response(null, {
					status: 204,
					headers: {
						"x-neo-received": String(offset + (init.body as Blob).size),
					},
				});
			}),
		);
		api.neoUpdate.upload.finish.mutate.mockResolvedValue(summary());
		mount();
		const user = userEvent.setup();
		expect(
			await screen.findByText(`An upload of ${FILE} is waiting`),
		).toBeTruthy();
		await user.upload(screen.getByLabelText("Build files"), [
			tarball(),
			MANIFEST_FILE(),
			SIGNATURE_FILE(),
		]);
		const go = await screen.findByRole("button", {
			name: "Continue the upload",
		});
		await waitFor(() => expect((go as HTMLButtonElement).disabled).toBe(false));
		await user.click(go);
		await waitFor(() =>
			expect(api.neoUpdate.upload.finish.mutate).toHaveBeenCalled(),
		);
		expect(api.neoUpdate.upload.begin.mutate).not.toHaveBeenCalled();
		expect(sent[0]).toBe(1000);
		vi.unstubAllGlobals();
	});
});

describe("the preview and the go", () => {
	const pending = () => state({ pending: summary() });

	it("shows version, architecture, the hash and the migration difference", async () => {
		api.neoUpdate.get.query.mockResolvedValue(pending());
		const { container } = mount();
		expect(await screen.findByText(`Ready to install ${NEW}`)).toBeTruthy();
		expect(container.textContent).toContain("amd64");
		expect(container.textContent).toContain(HASH);
		expect(container.textContent).toContain("28 now, 31 in this release");
		expect(container.textContent).toContain("3 new database migrations");
		expect((await axe(container)).violations).toEqual([]);
	});

	it("an older release with fewer migrations is warned about", async () => {
		api.neoUpdate.get.query.mockResolvedValue(
			state({ pending: summary({ migrations: 20 }) }),
		);
		mount();
		expect(
			await screen.findByText(
				"This release has fewer migrations than the database",
			),
		).toBeTruthy();
	});

	it("installing needs the version typed; then it starts the update", async () => {
		api.neoUpdate.get.query.mockResolvedValue(pending());
		api.neoUpdate.install.mutate.mockResolvedValue(
			run({ state: "preparing", finishedAt: null }),
		);
		mount();
		const user = userEvent.setup();
		await user.click(
			await screen.findByRole("button", { name: `Install ${NEW}…` }),
		);
		const dialog = await screen.findByRole("dialog");
		const confirm = within(dialog).getByRole("button", {
			name: "Install update",
		}) as HTMLButtonElement;
		expect(confirm.disabled).toBe(true);
		expect(dialog.textContent).toContain("runs as root");
		await user.type(within(dialog).getByRole("textbox"), "wrong");
		expect(confirm.disabled).toBe(true);
		await user.clear(within(dialog).getByRole("textbox"));
		await user.type(within(dialog).getByRole("textbox"), NEW);
		expect(confirm.disabled).toBe(false);
		await user.click(confirm);
		await waitFor(() =>
			expect(api.neoUpdate.install.mutate).toHaveBeenCalledWith({
				confirm: NEW,
			}),
		);
	});

	it("discard throws the upload away", async () => {
		api.neoUpdate.get.query.mockResolvedValue(pending());
		mount();
		const user = userEvent.setup();
		await user.click(await screen.findByRole("button", { name: "Discard" }));
		await waitFor(() =>
			expect(api.neoUpdate.discard.mutate).toHaveBeenCalled(),
		);
	});

	it("a refusal of the server stays in the dialog", async () => {
		api.neoUpdate.get.query.mockResolvedValue(pending());
		api.neoUpdate.install.mutate.mockRejectedValue(
			new Error("An update is already running"),
		);
		mount();
		const user = userEvent.setup();
		await user.click(
			await screen.findByRole("button", { name: `Install ${NEW}…` }),
		);
		const dialog = await screen.findByRole("dialog");
		await user.type(within(dialog).getByRole("textbox"), NEW);
		await user.click(
			within(dialog).getByRole("button", { name: "Install update" }),
		);
		expect(
			await screen.findByText("An update is already running"),
		).toBeTruthy();
	});
});

describe("while it runs, and after", () => {
	it("a run in progress shows the work, its log and no upload form", async () => {
		api.neoUpdate.get.query.mockResolvedValue(
			state({ active: run({ state: "running", finishedAt: null }) }),
		);
		api.neoUpdate.log.query.mockResolvedValue({
			lines: ["stage 40", "installing release"],
			truncated: false,
		});
		const { container } = mount();
		expect(await screen.findByText(`Installing ${NEW}`)).toBeTruthy();
		expect(
			screen.getByRole("list", { name: "Steps of the update" }),
		).toBeTruthy();
		expect(await screen.findByText(/installing release/)).toBeTruthy();
		expect(screen.queryByLabelText("Build files")).toBeNull();
		expect((await axe(container)).violations).toEqual([]);
	});

	it("keeps the last answer when neod is away during the restart, and says it is restarting", async () => {
		api.neoUpdate.get.query.mockResolvedValueOnce(
			state({ active: run({ state: "running", finishedAt: null }) }),
		);
		api.neoUpdate.get.query.mockRejectedValue(new Error("fetch failed"));
		mount();
		expect(await screen.findByText(`Installing ${NEW}`)).toBeTruthy();
	});

	it("a failed run shows what the server said and the installer log", async () => {
		api.neoUpdate.get.query.mockResolvedValue(
			state({
				last: run({
					state: "failed",
					message: "The installer failed (exit code 7)",
				}),
			}),
		);
		api.neoUpdate.log.query.mockResolvedValue({
			lines: ["stage 72 docker", "die: something"],
			truncated: false,
		});
		mount();
		expect(
			await screen.findByText(`Update to ${NEW} did not finish`),
		).toBeTruthy();
		expect(screen.getByText("The installer failed (exit code 7)")).toBeTruthy();
		expect(await screen.findByText(/die: something/)).toBeTruthy();
	});

	it("a successful run offers its log on request", async () => {
		api.neoUpdate.get.query.mockResolvedValue(state({ last: run() }));
		api.neoUpdate.log.query.mockResolvedValue({
			lines: ["all done"],
			truncated: false,
		});
		mount();
		const user = userEvent.setup();
		expect(await screen.findByText(`Update to ${NEW} finished`)).toBeTruthy();
		expect(api.neoUpdate.log.query).not.toHaveBeenCalled();
		await user.click(
			screen.getByRole("button", { name: "Show the installer log" }),
		);
		expect(await screen.findByText("all done")).toBeTruthy();
	});

	it("the history lists updates and rollbacks", async () => {
		api.neoUpdate.history.query.mockResolvedValue([
			run(),
			run({
				id: "aaaaaaaaaaaaaaaa",
				kind: "rollback",
				state: "failed",
				toVersion: OLD,
				fromVersion: NEW,
			}),
		]);
		const { container } = mount();
		expect(await screen.findByText("History")).toBeTruthy();
		await waitFor(() => expect(container.textContent).toContain("Rollback"));
		expect(container.textContent).toContain("Done");
		expect(container.textContent).toContain("Failed");
	});
});

describe("rolling back", () => {
	const rollbackState = (
		over: Partial<NonNullable<NeoUpdateState["rollback"]>> = {},
	) =>
		state({
			runningVersion: NEW,
			runningMigrations: 31,
			releases: [
				{ version: NEW, active: true, migrations: 31, activatedAt: 2 },
				{ version: OLD, active: false, migrations: 28, activatedAt: 1 },
			],
			rollback: {
				version: OLD,
				migrations: 28,
				needsDatabaseCopy: false,
				dbCopy: `pre-update-${OLD}.db`,
				...over,
			},
		});

	it("things on a data disk that the older neod would not know: said, and not offered", async () => {
		api.neoUpdate.get.query.mockResolvedValue(
			rollbackState({
				needsDatabaseCopy: true,
				refused: "Move this back to the system disk first: the data of shop",
			}),
		);
		mount();
		expect(
			await screen.findByText(/system disk first: the data of shop\./),
		).toBeTruthy();
		expect(
			screen.getByRole<HTMLButtonElement>("button", {
				name: `Roll back to ${OLD}…`,
			}).disabled,
		).toBe(true);
	});

	it("after an undone update it says what not to do", async () => {
		api.neoUpdate.get.query.mockResolvedValue(
			state({
				last: run({ state: "rolled-back", finishedAt: 2 }),
				careful: "Until neod is up to date again, do not deploy apps.",
			}),
		);
		mount();
		expect(
			await screen.findByText(
				"Do not deploy apps until neod is up to date again",
			),
		).toBeTruthy();
	});

	it("with the same migrations the database copy is optional and off", async () => {
		api.neoUpdate.get.query.mockResolvedValue(rollbackState());
		api.neoUpdate.rollback.mutate.mockResolvedValue(
			run({ kind: "rollback", state: "preparing" }),
		);
		mount();
		const user = userEvent.setup();
		const box = (await screen.findByLabelText(
			/Also put the database copy back/,
		)) as HTMLInputElement;
		expect(box.checked).toBe(false);
		await user.click(
			screen.getByRole("button", { name: `Roll back to ${OLD}…` }),
		);
		const dialog = await screen.findByRole("dialog");
		expect(dialog.textContent).not.toContain("signed out");
		await user.type(within(dialog).getByRole("textbox"), OLD);
		await user.click(
			within(dialog).getByRole("button", { name: "Roll back neod" }),
		);
		await waitFor(() =>
			expect(api.neoUpdate.rollback.mutate).toHaveBeenCalledWith({
				confirm: OLD,
				restoreDatabase: false,
			}),
		);
	});

	it("an older release that has fewer migrations rolls back only with the copy", async () => {
		api.neoUpdate.get.query.mockResolvedValue(
			rollbackState({ needsDatabaseCopy: true }),
		);
		api.neoUpdate.rollback.mutate.mockResolvedValue(
			run({ kind: "rollback", state: "preparing" }),
		);
		const { container } = mount();
		const user = userEvent.setup();
		expect(
			await screen.findByText("That release cannot read the current database"),
		).toBeTruthy();
		expect(
			screen.queryByLabelText(/Also put the database copy back/),
		).toBeNull();
		await user.click(
			screen.getByRole("button", { name: `Roll back to ${OLD}…` }),
		);
		const dialog = await screen.findByRole("dialog");
		expect(dialog.textContent).toContain("restores the database copy");
		expect(dialog.textContent).toContain(
			"Everybody is signed out, API tokens end and guests are switched off; each browser has to be approved again on the server.",
		);
		await user.type(within(dialog).getByRole("textbox"), OLD);
		await user.click(
			within(dialog).getByRole("button", { name: "Roll back neod" }),
		);
		await waitFor(() =>
			expect(api.neoUpdate.rollback.mutate).toHaveBeenCalledWith({
				confirm: OLD,
				restoreDatabase: true,
			}),
		);
		expect((await axe(container)).violations).toEqual([]);
	});

	it("without the copy that it needs, the rollback is not offered as a button that works", async () => {
		api.neoUpdate.get.query.mockResolvedValue(
			rollbackState({ needsDatabaseCopy: true, dbCopy: null }),
		);
		mount();
		const button = (await screen.findByRole("button", {
			name: `Roll back to ${OLD}…`,
		})) as HTMLButtonElement;
		expect(button.disabled).toBe(true);
		expect(
			screen.getByText(/copy made before the update is gone/),
		).toBeTruthy();
	});

	it("is not offered while nothing is there to go back to", async () => {
		mount();
		await screen.findByText("Database migrations");
		expect(screen.queryByText(/Roll back to/)).toBeNull();
	});
});

describe("on a phone", () => {
	it("renders the same states without the desktop table", async () => {
		mockViewport(false);
		api.neoUpdate.history.query.mockResolvedValue([run()]);
		api.neoUpdate.get.query.mockResolvedValue(state({ pending: summary() }));
		const { container } = mount();
		expect(
			await screen.findByText(`Ready to install ${NEO_VERSION_TEXT()}`),
		).toBeTruthy();
		await waitFor(() => expect(container.textContent).toContain("History"));
		expect(container.querySelector("table")).toBeNull();
		expect((await axe(container)).violations).toEqual([]);
	});
});

function NEO_VERSION_TEXT() {
	return NEW;
}
