import type { IsoImage, JobView } from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	createMemoryHistory,
	createRootRoute,
	createRouter,
	RouterProvider,
} from "@tanstack/react-router";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";
import { ToastProvider } from "@/components/ui/toast";
import { SEED_MACHINES } from "@/features/machines/test-fixtures";
import {
	LOCAL,
	SECOND,
} from "@/features/settings/boxes/hardware/test-fixtures";
import { trpcError } from "@/test/errors";
import { mockViewport } from "@/test/media";
import { IsoLibraryPage, type LibrarySearch } from "./IsoLibraryPage";
import { makerDay } from "./ready";

// The library's other two tabs: the disk images and the ready systems.

const GIB = 1024 ** 3;
const image = (over: Partial<IsoImage>): IsoImage => ({
	name: "x.qcow2",
	pool: "neo-iso",
	folder: null,
	sizeBytes: 40 * GIB,
	kind: "disk-image",
	addedAt: 1_700_000_000_000,
	usedBy: [],
	...over,
});
const BUILD = "debian-13-generic-amd64-20261220.qcow2";
const IMAGES: IsoImage[] = [
	image({ name: "debian.iso", kind: "installer", sizeBytes: GIB }),
	image({
		name: "base.qcow2",
		checked: true,
		format: "qcow2",
		virtualBytes: 40e9,
		fileBytes: 2.1e9,
		origin: { kind: "machine", ref: "dev-debian-01" },
		usedBy: [
			{ machine: "web-1", how: "source" },
			{ machine: "web-2", how: "source" },
		],
	}),
	image({ name: "old.vmdk", checked: false, sizeBytes: 3e9 }),
	image({
		name: BUILD,
		checked: true,
		format: "qcow2",
		virtualBytes: 3e9,
		fileBytes: 437e6,
		origin: { kind: "ready", ref: "debian-13", makerDate: "2026-12-17" },
	}),
];
const SYSTEMS = [
	{
		id: "debian-13",
		label: "Debian 13",
		host: "cloud.debian.org",
		signed: false,
		check:
			"Checksum from the maker's server over https; the maker signs none for these images",
		listDate: "2026-12-17",
		have: [{ name: BUILD, makerDate: "2026-12-17" }],
	},
	{
		id: "ubuntu-26.04",
		label: "Ubuntu 26.04 LTS",
		host: "cloud-images.ubuntu.com",
		signed: true,
		check: "Checksum signed by the maker",
		listDate: null,
		have: [],
	},
];

const mocks = vi.hoisted(() => ({
	isoList: vi.fn(),
	isoDelete: vi.fn(),
	readyList: vi.fn(),
	readyGet: vi.fn(),
	jobsList: vi.fn(),
	jobWatch: vi.fn(),
	jobCancel: vi.fn(),
	features: vi.fn(),
	boxesList: vi.fn(),
}));

vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		machines: {
			list: { query: async () => SEED_MACHINES },
			watch: { subscribe: () => ({ unsubscribe: () => {} }) },
		},
		iso: {
			list: { query: mocks.isoList },
			delete: { mutate: mocks.isoDelete },
			ready: {
				list: { query: mocks.readyList },
				get: { mutate: mocks.readyGet },
			},
		},
		jobs: {
			list: { query: mocks.jobsList },
			watch: { subscribe: mocks.jobWatch },
			cancel: { mutate: mocks.jobCancel },
		},
		features: { list: { query: mocks.features } },
		boxes: {
			list: { query: mocks.boxesList },
			watch: { subscribe: () => ({ unsubscribe: () => {} }) },
		},
		host: { info: { query: async () => ({ timeZone: "Europe/Berlin" }) } },
	},
}));

let watching: ((view: JobView) => void) | undefined;
const job = (over: Partial<JobView>): JobView => ({
	id: "abcdefghijkl",
	kind: "iso.download",
	state: "running",
	progress: 40,
	message: "",
	steps: [{ label: "Download the file", state: "running" }],
	target: "ubuntu-26.04-server-cloudimg-amd64-20261229.img",
	createdAt: 1,
	updatedAt: 2,
	result: null,
	...over,
});

function show(search: LibrarySearch) {
	const queryClient = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const root = createRootRoute({
		component: () => (
			<ToastProvider>
				<main>
					<IsoLibraryPage {...search} />
				</main>
			</ToastProvider>
		),
	});
	const router = createRouter({
		routeTree: root,
		history: createMemoryHistory({ initialEntries: ["/machines/library"] }),
	});
	render(
		<QueryClientProvider client={queryClient}>
			<RouterProvider router={router} />
		</QueryClientProvider>,
	);
	return router;
}

const rowOf = async (name: string) =>
	(await screen.findByText(name)).closest("tr") as HTMLElement;
const systemRow = async (name: RegExp) =>
	(await screen.findByRole("heading", { name })).closest("li") as HTMLElement;

beforeEach(() => {
	mockViewport(true);
	watching = undefined;
	mocks.isoList.mockReset().mockResolvedValue(IMAGES);
	mocks.isoDelete.mockReset().mockResolvedValue({ ok: true });
	mocks.readyList.mockReset().mockResolvedValue(SYSTEMS);
	mocks.readyGet
		.mockReset()
		.mockResolvedValue({ jobId: "abcdefghijkl", name: "x" });
	mocks.jobsList.mockReset().mockResolvedValue([]);
	mocks.jobWatch.mockReset().mockImplementation((_, observer) => {
		watching = observer.onData;
		return { unsubscribe: () => {} };
	});
	mocks.jobCancel.mockReset().mockResolvedValue({ ok: true });
	mocks.features
		.mockReset()
		.mockResolvedValue(["machines", "settings", "machines.iso-url"]);
	mocks.boxesList.mockReset().mockResolvedValue([]);
});

describe("the tab Disk images", () => {
	it("shows the disk, what is really used, the format, where it is from and what was made from it", async () => {
		show({ show: "images" });
		const base = await rowOf("base.qcow2");
		expect(base.textContent).toContain("40 GB");
		expect(base.textContent).toContain("2.1 GB");
		expect(base.textContent).toContain("QCOW2");
		expect(base.textContent).toContain("Made from dev-debian-01");
		expect(
			within(base)
				.getAllByRole("link", { name: /web-/ })
				.map((a) => a.getAttribute("href")),
		).toEqual(["/machines/web-1", "/machines/web-2"]);
		const old = await rowOf("old.vmdk");
		expect(old.textContent).toContain("Not checked yet");
		expect(old.textContent).toContain("—");
		expect((await rowOf(BUILD)).textContent).toContain(
			`Debian 13, made on ${makerDay("2026-12-17")}`,
		);
		expect(screen.queryByText("debian.iso")).toBeNull();
	});

	it("keeps the disk images out of the ISO files, and the tabs go by the address", async () => {
		const router = show({});
		await screen.findByText("debian.iso");
		expect(screen.queryByText("base.qcow2")).toBeNull();
		await userEvent.click(screen.getByRole("tab", { name: /Disk images/ }));
		await waitFor(() =>
			expect(router.state.location.href).toBe("/machines/library?show=images"),
		);
	});

	it("makes a machine from an image by a link", async () => {
		show({ show: "images" });
		expect(
			within(await rowOf("base.qcow2"))
				.getByRole("link", { name: "Create machine" })
				.getAttribute("href"),
		).toBe("/machines/new?source=import&image=base.qcow2");
	});

	it("names the machines made from it before it deletes, and shows a refusal", async () => {
		mocks.isoDelete.mockRejectedValue(
			trpcError("base.qcow2 is being read for a new machine.", "CONFLICT"),
		);
		show({ show: "images" });
		const user = userEvent.setup();
		await user.click(
			within(await rowOf("base.qcow2")).getByRole("button", {
				name: "More actions",
			}),
		);
		await user.click(await screen.findByRole("menuitem", { name: /Delete/ }));
		const dialog = await screen.findByRole("dialog");
		expect(dialog.textContent).toContain(
			"Made from it: web-1, web-2. They are copies and keep working.",
		);
		await user.click(
			within(dialog).getByRole("button", { name: "Delete image" }),
		);
		expect(
			await within(dialog).findByText(/is being read for a new machine/),
		).toBeTruthy();
	});

	it("says all of it on a phone too", async () => {
		mockViewport(false);
		show({ show: "images" });
		const card = (await screen.findByText("base.qcow2")).closest(
			"article, li, .rt-list > *",
		);
		expect(card?.textContent).toContain("40 GB disk · 2.1 GB really used");
		expect(card?.textContent).toContain("Made from it: web-1, web-2");
	});

	it("leads to a new machine from the menu of a phone's row, which has no buttons", async () => {
		const user = userEvent.setup();
		mockViewport(false);
		show({ show: "images" });
		const card = (await screen.findByText("base.qcow2")).closest(
			".lrow",
		) as HTMLElement;
		await user.click(
			within(card).getByRole("button", { name: "More actions" }),
		);
		const sheet = await screen.findByRole("dialog");
		expect(within(sheet).getByText("Create machine")).toBeTruthy();
		expect(within(sheet).getByText("Delete…")).toBeTruthy();
		expect(within(sheet).queryByText("Attach…")).toBeNull();
	});

	it("says what to do while there is none", async () => {
		mocks.isoList.mockResolvedValue([IMAGES[0]]);
		show({ show: "images" });
		expect(await screen.findByText("No disk images yet")).toBeTruthy();
	});

	it("has no accessibility violations", async () => {
		show({ show: "images" });
		await screen.findByRole("table");
		const results = await axe(document.body);
		expect(results.violations.map((v) => v.id)).toEqual([]);
	});
});

describe("the tab Ready systems", () => {
	it("says maker, version, size, how it is checked and how old the list is", async () => {
		show({ show: "ready" });
		const debian = await systemRow(/Debian 13/);
		expect(debian.textContent).toContain("437 MB · from cloud.debian.org");
		expect(debian.textContent).toContain("the maker signs none");
		expect(debian.textContent).toMatch(/\((\d+ days? old|today)\)/);
		expect(debian.textContent).toContain(
			`list is from ${makerDay("2026-12-17")}`,
		);
		expect(debian.textContent).toContain(`In the library: ${BUILD}`);
		const ubuntu = await systemRow(/Ubuntu 26\.04 LTS/);
		expect(ubuntu.textContent).toContain("About 850 MB");
		expect(ubuntu.textContent).toContain("Checksum signed by the maker");
		expect(ubuntu.textContent).toContain(
			"The maker's list is read when you download it",
		);
		expect(
			within(ubuntu)
				.getByRole("link", { name: /Create a machine/ })
				.getAttribute("href"),
		).toBe("/machines/new?source=ready&system=ubuntu-26.04");
	});

	it("downloads one, follows it, and reads the library again when it is there", async () => {
		show({ show: "ready" });
		const ubuntu = await systemRow(/Ubuntu/);
		await userEvent.click(
			within(ubuntu).getByRole("button", { name: /Download/ }),
		);
		expect(mocks.readyGet).toHaveBeenCalledWith({ id: "ubuntu-26.04" });
		await waitFor(() => expect(watching).toBeDefined());
		act(() => watching?.(job({})));
		expect(within(ubuntu).getByText("Download the file")).toBeTruthy();
		await userEvent.click(
			within(ubuntu).getByRole("button", { name: "Cancel download" }),
		);
		expect(mocks.jobCancel).toHaveBeenCalledWith({ id: "abcdefghijkl" });
		const reads = mocks.readyList.mock.calls.length;
		act(() => watching?.(job({ state: "succeeded" })));
		await waitFor(() =>
			expect(mocks.readyList.mock.calls.length).toBeGreaterThan(reads),
		);
		expect(within(ubuntu).queryByRole("progressbar")).toBeNull();
	});

	it("shows why a download did not start, and why one failed", async () => {
		mocks.readyGet.mockRejectedValueOnce(
			trpcError(`An image named ${BUILD} already exists`, "CONFLICT"),
		);
		show({ show: "ready" });
		const debian = await systemRow(/Debian 13/);
		const get = within(debian).getByRole("button", { name: /Get the newest/ });
		await userEvent.click(get);
		expect(await within(debian).findByText(/already exists/)).toBeTruthy();
		await userEvent.click(get);
		await waitFor(() => expect(watching).toBeDefined());
		act(() =>
			watching?.(
				job({ state: "failed", message: "The signature does not fit" }),
			),
		);
		expect(
			await within(debian).findByText("The signature does not fit"),
		).toBeTruthy();
		expect(within(debian).queryByText(/already exists/)).toBeNull();
	});

	it("finds a download that runs already", async () => {
		mocks.jobsList.mockResolvedValue([job({})]);
		show({ show: "ready" });
		const ubuntu = await systemRow(/Ubuntu/);
		await waitFor(() => expect(watching).toBeDefined());
		act(() => watching?.(job({})));
		expect(await within(ubuntu).findByText("Download the file")).toBeTruthy();
		expect(
			within(ubuntu).getByRole<HTMLButtonElement>("button", {
				name: /^Download/,
			}).disabled,
		).toBe(true);
	});

	it("asks the second box for its own list, and downloads into its library", async () => {
		mocks.boxesList.mockResolvedValue([LOCAL, SECOND]);
		show({ show: "ready" });
		await userEvent.selectOptions(
			await screen.findByRole("combobox", { name: "For the library of" }),
			SECOND.id,
		);
		await waitFor(() =>
			expect(mocks.readyList).toHaveBeenLastCalledWith({ box: SECOND.id }),
		);
		await userEvent.click(
			within(await systemRow(/Ubuntu/)).getByRole("button", {
				name: /Download/,
			}),
		);
		expect(mocks.readyGet).toHaveBeenCalledWith({
			id: "ubuntu-26.04",
			box: SECOND.id,
		});
	});

	it("says so for a processor without ready systems, and when the list cannot be read", async () => {
		mocks.readyList.mockResolvedValue([]);
		show({ show: "ready" });
		expect(
			await screen.findByText("No ready systems for this processor"),
		).toBeTruthy();
	});

	it("shows why the list could not be read", async () => {
		mocks.readyList.mockRejectedValue(new Error("The host did not answer."));
		show({ show: "ready" });
		expect(await screen.findByText("The host did not answer.")).toBeTruthy();
	});

	it("is not there without downloads from the internet", async () => {
		mocks.features.mockResolvedValue(["machines"]);
		show({ show: "ready" });
		await screen.findByText("debian.iso");
		expect(screen.queryByRole("tab", { name: "Ready systems" })).toBeNull();
		expect(mocks.readyList).not.toHaveBeenCalled();
	});

	it("has no accessibility violations", async () => {
		show({ show: "ready" });
		await systemRow(/Debian 13/);
		const results = await axe(document.body);
		expect(results.violations.map((v) => v.id)).toEqual([]);
	});
});
