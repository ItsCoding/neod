import type { IsoImage, JobView, NasMount, NasSetting } from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";
import { trpcError } from "@/test/errors";
import { keptApp } from "@/test/kept-app";
import { AddImageDialog } from "./AddImageDialog";
import { nameFromUrl } from "./UrlPanel";

type Observer = { onData: (view: JobView) => void; onError: () => void };

const mocks = vi.hoisted(() => ({
	features: vi.fn(),
	download: vi.fn(),
	watch: vi.fn(),
	cancel: vi.fn(),
	nasGet: vi.fn(),
	nasSet: vi.fn(),
	nasBrowse: vi.fn(),
	nasShares: vi.fn(),
	nasRefresh: vi.fn(),
	isoList: vi.fn(),
}));

vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		features: { list: { query: mocks.features } },
		iso: {
			list: { query: mocks.isoList },
			download: { mutate: mocks.download },
			nas: {
				get: { query: mocks.nasGet },
				set: { mutate: mocks.nasSet },
				browse: { query: mocks.nasBrowse },
				shares: { query: mocks.nasShares },
				refresh: { mutate: mocks.nasRefresh },
			},
			upload: {},
		},
		jobs: {
			watch: { subscribe: mocks.watch },
			cancel: { mutate: mocks.cancel },
		},
	},
}));

let observer: Observer | undefined;
const view = (over: Partial<JobView>): JobView => ({
	id: "abcdefghijkl",
	kind: "iso.download",
	state: "running",
	progress: 40,
	message: "40 MB of 100 MB",
	steps: [
		{ label: "Download the file", state: "running" },
		{ label: "Add it to the library", state: "pending" },
	],
	target: "debian.iso",
	createdAt: 1,
	updatedAt: 1,
	result: null,
	...over,
});

function renderDialog(
	onClose = vi.fn(),
	wrapper?: (props: { children: ReactNode }) => ReactNode,
) {
	const queryClient = new QueryClient({
		defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
	});
	render(
		<QueryClientProvider client={queryClient}>
			<AddImageDialog onClose={onClose} />
		</QueryClientProvider>,
		{ wrapper },
	);
	return { onClose, queryClient };
}

const NAS_IMAGE: IsoImage = {
	name: "ubuntu.iso",
	pool: "neo-nas",
	folder: null,
	sizeBytes: 2 * 1024 ** 3,
	kind: "installer",
	addedAt: null,
	usedBy: [],
};

beforeEach(() => {
	observer = undefined;
	mocks.features
		.mockReset()
		.mockResolvedValue(["machines", "machines.iso-url", "machines.iso-nas"]);
	mocks.download.mockReset().mockResolvedValue({ jobId: "abcdefghijkl" });
	mocks.cancel.mockReset().mockResolvedValue({ ok: true });
	mocks.watch
		.mockReset()
		.mockImplementation((_input: unknown, next: Observer) => {
			observer = next;
			return { unsubscribe: () => {} };
		});
	mocks.nasGet
		.mockReset()
		.mockResolvedValue({ mount: null, folder: "", includeSubfolders: false });
	mocks.nasSet.mockReset().mockImplementation(async (next) => next);
	mocks.nasShares.mockReset().mockResolvedValue([SHARE]);
	mocks.nasRefresh.mockReset().mockResolvedValue({ ok: true });
	mocks.nasBrowse.mockReset().mockResolvedValue([
		{ name: "isos", dir: true, sizeBytes: null },
		{ name: "debian.iso", dir: false, sizeBytes: 100 },
	]);
	mocks.isoList.mockReset().mockResolvedValue([NAS_IMAGE]);
});

describe("nameFromUrl", () => {
	it("takes the last segment and makes it a library name", () => {
		expect(nameFromUrl("https://example.org/pub/debian 13.iso")).toBe(
			"debian_13.iso",
		);
		expect(nameFromUrl("https://example.org/a/b/ubuntu-24.04.iso?x=1")).toBe(
			"ubuntu-24.04.iso",
		);
		expect(nameFromUrl("https://example.org/")).toBe("");
		expect(nameFromUrl("not a url")).toBe("");
	});
});

describe("Add image tabs", () => {
	it("shows no tabs when neither feature is on", async () => {
		mocks.features.mockResolvedValue(["machines"]);
		renderDialog();
		await screen.findByRole("dialog", { name: "Add image" });
		await waitFor(() => expect(mocks.features).toHaveBeenCalled());
		expect(screen.queryByRole("tab")).toBeNull();
		expect(screen.queryByText("From URL")).toBeNull();
		expect(screen.queryByText("NAS")).toBeNull();
	});

	it("shows only the tabs of the features that are on", async () => {
		mocks.features.mockResolvedValue(["machines", "machines.iso-url"]);
		renderDialog();
		expect(await screen.findByRole("tab", { name: "From URL" })).toBeTruthy();
		expect(screen.queryByRole("tab", { name: "NAS" })).toBeNull();
	});
});

describe("From URL", () => {
	async function open(wrapper?: (props: { children: ReactNode }) => ReactNode) {
		const user = userEvent.setup();
		const { onClose, queryClient } = renderDialog(vi.fn(), wrapper);
		await user.click(await screen.findByRole("tab", { name: "From URL" }));
		return { user, onClose, queryClient };
	}

	it("suggests the name, warns about a missing checksum and starts the download with the options", async () => {
		const { user } = await open();
		const download = screen.getByRole("button", { name: "Download" });
		expect((download as HTMLButtonElement).disabled).toBe(true);
		await user.type(
			screen.getByLabelText("Address"),
			"https://example.org/pub/debian-13.iso",
		);
		expect(
			(screen.getByLabelText("Name in the library") as HTMLInputElement).value,
		).toBe("debian-13.iso");
		expect(screen.getByText("No checksum")).toBeTruthy();
		await user.click(
			screen.getByRole("checkbox", { name: /Allow a LAN address/ }),
		);
		await user.type(screen.getByLabelText(/SHA-256 checksum/), "A".repeat(64));
		expect(screen.queryByText("No checksum")).toBeNull();
		await user.click(download);
		await waitFor(() => expect(mocks.download).toHaveBeenCalledTimes(1));
		expect(mocks.download).toHaveBeenCalledWith({
			url: "https://example.org/pub/debian-13.iso",
			name: "debian-13.iso",
			allowLan: true,
			sha256: "a".repeat(64),
		});
	});

	it("refuses an address that is not http(s) and a malformed checksum", async () => {
		const { user } = await open();
		await user.type(
			screen.getByLabelText("Address"),
			"ftp://example.org/x.iso",
		);
		expect(
			screen.getByText("Enter an http:// or https:// address."),
		).toBeTruthy();
		await user.clear(screen.getByLabelText("Address"));
		await user.type(
			screen.getByLabelText("Address"),
			"https://example.org/x.iso",
		);
		await user.type(screen.getByLabelText(/SHA-256 checksum/), "xyz");
		expect(screen.getByText(/64 hexadecimal characters/)).toBeTruthy();
		expect(
			(screen.getByRole("button", { name: "Download" }) as HTMLButtonElement)
				.disabled,
		).toBe(true);
	});

	it("shows the progress of the job, then closes when it has succeeded", async () => {
		const { user, onClose } = await open();
		await user.type(
			screen.getByLabelText("Address"),
			"https://example.org/x.iso",
		);
		await user.click(screen.getByRole("button", { name: "Download" }));
		await waitFor(() => expect(observer).toBeDefined());
		act(() => observer?.onData(view({})));
		expect(await screen.findByText("40 MB of 100 MB")).toBeTruthy();
		expect(screen.getByText("Download the file")).toBeTruthy();
		act(() => observer?.onData(view({ state: "succeeded", progress: 100 })));
		await waitFor(() => expect(onClose).toHaveBeenCalled());
	});

	it("a download that ends without success still has the library list read again (the job outlives what the panel shows)", async () => {
		const { user, queryClient } = await open();
		const invalidate = vi.spyOn(queryClient, "invalidateQueries");
		await user.type(
			screen.getByLabelText("Address"),
			"https://example.org/x.iso",
		);
		await user.click(screen.getByRole("button", { name: "Download" }));
		await waitFor(() => expect(observer).toBeDefined());
		expect(invalidate).not.toHaveBeenCalledWith({ queryKey: ["iso", "list"] });
		act(() => observer?.onData(view({ state: "failed", message: "refused" })));
		await waitFor(() =>
			expect(invalidate).toHaveBeenCalledWith({ queryKey: ["iso", "list"] }),
		);
	});

	// the download goes on without the page: a link or a tab loses nothing, only the progress leaves the screen
	it("keeps its app for a running download without standing in the way of leaving it", async () => {
		const { Kept, held, blocks } = keptApp();
		const { user } = await open(Kept);
		await user.type(
			screen.getByLabelText("Address"),
			"https://example.org/x.iso",
		);
		await user.click(screen.getByRole("button", { name: "Download" }));
		await waitFor(() => expect(observer).toBeDefined());
		act(() => observer?.onData(view({})));
		await waitFor(() => expect(held()).toBe(true));
		expect(blocks()).toBe(false);
	});

	it("cancels a running download", async () => {
		const { user } = await open();
		await user.type(
			screen.getByLabelText("Address"),
			"https://example.org/x.iso",
		);
		await user.click(screen.getByRole("button", { name: "Download" }));
		await waitFor(() => expect(observer).toBeDefined());
		act(() => observer?.onData(view({})));
		await user.click(
			await screen.findByRole("button", { name: "Cancel download" }),
		);
		expect(mocks.cancel).toHaveBeenCalledWith({ id: "abcdefghijkl" });
	});

	it("shows the server's reason when the address is refused", async () => {
		mocks.download.mockRejectedValue(
			trpcError(
				"The address 127.0.0.1 is not allowed for a download",
				"BAD_REQUEST",
			),
		);
		const { user } = await open();
		await user.type(screen.getByLabelText("Address"), "http://127.0.0.1/x.iso");
		await user.click(screen.getByRole("button", { name: "Download" }));
		expect(
			await screen.findByText(
				"The address 127.0.0.1 is not allowed for a download",
			),
		).toBeTruthy();
	});

	it("shows why a failed download failed and offers another try", async () => {
		const { user } = await open();
		await user.type(
			screen.getByLabelText("Address"),
			"https://example.org/x.iso",
		);
		await user.click(screen.getByRole("button", { name: "Download" }));
		await waitFor(() => expect(observer).toBeDefined());
		act(() =>
			observer?.onData(
				view({
					state: "failed",
					message: "Checksum mismatch: expected a, got b",
				}),
			),
		);
		expect(await screen.findByText(/Checksum mismatch/)).toBeTruthy();
		expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
	});

	it("has no accessibility violations", async () => {
		await open();
		expect((await axe(document.body)).violations.map((v) => v.id)).toEqual([]);
	});
});

const SHARE: NasMount = {
	spec: {
		name: "nas",
		server: "192.168.1.20",
		export: "/volume1/neo",
		version: "3",
		readOnly: false,
	},
	purposes: ["iso"],
	status: {
		name: "nas",
		state: "mounted",
		since: 1,
		message: null,
		freeBytes: null,
		sizeBytes: null,
	},
};

const SET: NasSetting = {
	mount: "nas",
	folder: "isos",
	includeSubfolders: false,
};

describe("NAS", () => {
	async function open() {
		const user = userEvent.setup();
		renderDialog();
		await user.click(await screen.findByRole("tab", { name: "NAS" }));
		return user;
	}

	it("with no folder: pick the share, walk into a folder, and it is set (subfolders off by default)", async () => {
		const user = await open();
		expect(await screen.findByText("No NAS folder set")).toBeTruthy();
		await user.click(screen.getByRole("button", { name: "Choose folder" }));
		await waitFor(() =>
			expect(mocks.nasBrowse).toHaveBeenCalledWith({ name: "nas", rel: "" }),
		);
		await user.click(await screen.findByRole("button", { name: "isos" }));
		await waitFor(() =>
			expect(mocks.nasBrowse).toHaveBeenCalledWith({
				name: "nas",
				rel: "isos",
			}),
		);
		await user.click(screen.getByRole("button", { name: "Use this folder" }));
		await waitFor(() =>
			expect(mocks.nasSet).toHaveBeenCalledWith({
				mount: "nas",
				folder: "isos",
				includeSubfolders: false,
			}),
		);
	});

	it("the share itself can be picked (empty folder), with subfolders when asked for", async () => {
		const user = await open();
		await user.click(
			await screen.findByRole("button", { name: "Choose folder" }),
		);
		await user.click(
			screen.getByRole("checkbox", { name: "Include subfolders" }),
		);
		await user.click(
			await screen.findByRole("button", { name: "Use this folder" }),
		);
		await waitFor(() =>
			expect(mocks.nasSet).toHaveBeenCalledWith({
				mount: "nas",
				folder: "",
				includeSubfolders: true,
			}),
		);
	});

	it("without a mounted share it says where to add one and offers no picker", async () => {
		mocks.nasShares.mockResolvedValue([]);
		await open();
		expect(await screen.findByText("No NAS share is mounted")).toBeTruthy();
		expect(
			(
				screen.getByRole("button", {
					name: "Choose folder",
				}) as HTMLButtonElement
			).disabled,
		).toBe(true);
	});

	it("with a folder: shows it, the images grouped by subfolder, and says they stay where they are", async () => {
		mocks.nasGet.mockResolvedValue({ ...SET, includeSubfolders: true });
		mocks.isoList.mockResolvedValue([
			NAS_IMAGE,
			{
				...NAS_IMAGE,
				name: "debian.iso",
				pool: "neo-nas-0a1b2c3d",
				folder: "linux",
			},
		]);
		await open();
		expect(await screen.findByText("nas:/isos")).toBeTruthy();
		const top = await screen.findByRole("list", { name: "Images on the NAS" });
		expect(within(top).getByText("ubuntu.iso")).toBeTruthy();
		const linux = await screen.findByRole("list", {
			name: "Images on the NAS, linux",
		});
		expect(within(linux).getByText("debian.iso")).toBeTruthy();
		expect(screen.getByText(/The files stay where they are/)).toBeTruthy();
	});

	it("toggling Include subfolders on a set folder saves at once", async () => {
		mocks.nasGet.mockResolvedValue(SET);
		const user = await open();
		await user.click(
			await screen.findByRole("checkbox", { name: "Include subfolders" }),
		);
		await waitFor(() =>
			expect(mocks.nasSet).toHaveBeenCalledWith({
				...SET,
				includeSubfolders: true,
			}),
		);
	});

	it("Refresh re-reads the NAS pools", async () => {
		mocks.nasGet.mockResolvedValue(SET);
		const user = await open();
		await user.click(await screen.findByRole("button", { name: "Refresh" }));
		await waitFor(() => expect(mocks.nasRefresh).toHaveBeenCalledTimes(1));
	});

	it("warns when the share does not answer", async () => {
		mocks.nasGet.mockResolvedValue(SET);
		mocks.isoList.mockResolvedValue([{ ...NAS_IMAGE, unavailable: true }]);
		await open();
		expect(
			await screen.findByText("The NAS share is not answering"),
		).toBeTruthy();
	});

	it("Stop using it clears the setting", async () => {
		mocks.nasGet.mockResolvedValue(SET);
		const user = await open();
		await user.click(
			await screen.findByRole("button", { name: "Stop using it" }),
		);
		await waitFor(() =>
			expect(mocks.nasSet).toHaveBeenCalledWith({
				mount: null,
				folder: "",
				includeSubfolders: false,
			}),
		);
	});

	it("shows the server's reason when the folder is refused", async () => {
		mocks.nasSet.mockRejectedValue(
			trpcError("Eject the NAS images from haos first", "CONFLICT"),
		);
		mocks.nasGet.mockResolvedValue(SET);
		const user = await open();
		await user.click(
			await screen.findByRole("button", { name: "Stop using it" }),
		);
		expect(
			await screen.findByText("Eject the NAS images from haos first"),
		).toBeTruthy();
	});

	it("says so when a folder cannot be opened", async () => {
		mocks.nasBrowse.mockRejectedValue(
			trpcError("That folder does not exist", "BAD_REQUEST"),
		);
		const user = await open();
		await user.click(
			await screen.findByRole("button", { name: "Choose folder" }),
		);
		expect(await screen.findByText("That folder does not exist")).toBeTruthy();
	});
});
