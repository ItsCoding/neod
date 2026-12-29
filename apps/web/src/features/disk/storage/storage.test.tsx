import { EMPTY_STORAGE_LAYOUT, type NasMount } from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	createMemoryHistory,
	createRootRoute,
	createRoute,
	createRouter,
	RouterProvider,
} from "@tanstack/react-router";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { type ReactNode, useState } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "@/components/ui/toast";
import { ConfirmProvider } from "@/features/auth/ConfirmDialog";
import { trpcError } from "@/test/errors";
import { mockViewport } from "@/test/media";
import { AddMountDialog } from "./AddMountDialog";
import { FolderPicker } from "./FolderPicker";
import { MountCard } from "./MountCard";
import {
	StorageReachabilityRows,
	type StorageRow,
	storageRows,
	useNasRow,
} from "./rows";
import { StoragePage, type StorageSection } from "./StoragePage";
import { VmPoolReserveCard } from "./VmPoolReserveCard";

const api = vi.hoisted(() => ({
	machines: {
		storage: {
			get: { query: vi.fn() },
			set: { mutate: vi.fn() },
		},
	},
	auth: { confirm: { mutate: vi.fn() } },
	features: { list: { query: vi.fn() } },
	storage: {
		layout: {
			get: { query: vi.fn() },
			set: { mutate: vi.fn() },
		},
		mounts: {
			list: { query: vi.fn() },
			add: { mutate: vi.fn() },
			update: { mutate: vi.fn() },
			remove: { mutate: vi.fn() },
			mount: { mutate: vi.fn() },
			unmount: { mutate: vi.fn() },
			test: { mutate: vi.fn() },
			browse: { query: vi.fn() },
		},
	},
}));
vi.mock("@/lib/trpc", () => ({ trpcClient: api }));

const GB = 1e9;
const mount = (
	name: string,
	state: NasMount["status"]["state"],
	over: Partial<NasMount> = {},
): NasMount => ({
	spec: {
		name,
		server: "192.168.1.20",
		export: "/volume1/neo",
		version: "3",
		readOnly: false,
	},
	purposes: ["iso"],
	status: {
		name,
		state,
		since: Date.now() - 3_600_000,
		message: null,
		freeBytes: state === "mounted" ? 800 * GB : null,
		sizeBytes: state === "mounted" ? 1000 * GB : null,
	},
	...over,
});

const First = () => <h2>First</h2>;
const Hidden = () => <h2>Hidden</h2>;
const Third = () => <h2>Third</h2>;

function wrap(ui: ReactNode, path = "/") {
	const root = createRootRoute();
	const router = createRouter({
		routeTree: root.addChildren([
			createRoute({
				getParentRoute: () => root,
				path: "/",
				component: () => ui,
			}),
			createRoute({
				getParentRoute: () => root,
				path: "/settings/security",
				component: () => <p>security</p>,
			}),
			createRoute({
				getParentRoute: () => root,
				path: "/settings/storage",
				component: () => ui,
			}),
		]),
		history: createMemoryHistory({ initialEntries: [path] }),
	});
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
	});
	return render(
		<QueryClientProvider client={client}>
			<ToastProvider>
				<ConfirmProvider>
					<RouterProvider router={router} />
				</ConfirmProvider>
			</ToastProvider>
		</QueryClientProvider>,
	);
}

beforeEach(() => {
	mockViewport(true);
	for (const group of [
		api.storage.mounts,
		api.machines.storage,
		api.features.list,
		api.auth.confirm,
	])
		for (const fn of Object.values(group))
			if (typeof fn === "object")
				for (const f of Object.values(fn) as { mockReset: () => void }[])
					f.mockReset();
	api.features.list.query.mockResolvedValue(["home", "settings.storage"]);
	api.storage.mounts.list.query.mockResolvedValue([]);
	api.storage.layout.get.query.mockResolvedValue(EMPTY_STORAGE_LAYOUT);
	api.machines.storage.get.query.mockResolvedValue({ reservePercent: 10 });
});

describe("Settings > Storage", () => {
	it("shows an empty state with an Add share action when there is no share", async () => {
		wrap(<StoragePage />, "/settings/storage");
		expect(await screen.findByText("No NAS share yet")).toBeTruthy();
		expect(
			screen.getAllByRole("button", { name: "Add share" }).length,
		).toBeGreaterThan(0);
	});

	it("storage sections render in order and only with their feature", async () => {
		const sections: StorageSection[] = [
			{ id: "a", feature: "settings.storage", component: First },
			{ id: "b", feature: "settings.network", component: Hidden },
			{ id: "c", feature: "home", component: Third },
		];
		wrap(<StoragePage sections={sections} />, "/settings/storage");
		await screen.findByText("First");
		const titles = screen
			.getAllByRole("heading", { level: 2 })
			.map((h) => h.textContent);
		expect(titles).toEqual(["First", "Third"]);
		expect(screen.queryByText("Hidden")).toBeNull();
	});

	it("the VM pool reserve is shown only with the machines feature, never as an error on a host without VMs", async () => {
		api.features.list.query.mockResolvedValue(["home", "settings.storage"]);
		wrap(<StoragePage />, "/settings/storage");
		expect(await screen.findByText("No NAS share yet")).toBeTruthy();
		expect(screen.queryByLabelText(/Share of the pool kept free/)).toBeNull();
		expect(screen.queryByText("Could not read the reserve")).toBeNull();
		expect(api.machines.storage.get.query).not.toHaveBeenCalled();
	});

	it("with the machines feature the VM pool reserve is there", async () => {
		api.features.list.query.mockResolvedValue([
			"home",
			"settings.storage",
			"machines",
		]);
		wrap(<StoragePage />, "/settings/storage");
		expect(await screen.findByDisplayValue("10")).toBeTruthy();
	});

	it("without the storage feature the default section is not shown", async () => {
		api.features.list.query.mockResolvedValue(["home"]);
		wrap(<StoragePage />, "/settings/storage");
		await waitFor(() => expect(api.features.list.query).toHaveBeenCalled());
		expect(screen.queryByText("NAS shares")).toBeNull();
	});

	it("lists a mounted, a stalled, a failed, an unmounted and a foreign share with their states", async () => {
		api.storage.mounts.list.query.mockResolvedValue([
			mount("nas", "mounted"),
			mount("slow", "stalled", { purposes: [] }),
			mount("bad", "failed"),
			mount("off", "unmounted"),
			mount("old", "unmounted", { foreign: true, purposes: [] }),
		]);
		wrap(<StoragePage />, "/settings/storage");
		expect(await screen.findByText("Mounted")).toBeTruthy();
		expect(screen.getByText("Not answering")).toBeTruthy();
		expect(screen.getByText("Failed")).toBeTruthy();
		expect(screen.getAllByText("Not mounted").length).toBeGreaterThan(0);
		expect(screen.getByText("Not set up by neod")).toBeTruthy();
		expect(screen.getByText("This share is not answering")).toBeTruthy();
		// A mounted share shows its fill level.
		expect(screen.getByText("800 GB free")).toBeTruthy();
		expect(screen.getAllByText("NFS v3").length).toBeGreaterThan(0);
	});
});

describe("VM pool reserve", () => {
	it("shows the stored share and saves only a changed, valid value", async () => {
		const user = userEvent.setup();
		api.machines.storage.set.mutate.mockResolvedValue({ reservePercent: 20 });
		wrap(<VmPoolReserveCard />, "/settings/storage");
		const input = (await screen.findByDisplayValue("10")) as HTMLInputElement;
		expect(input.value).toBe("10");
		const save = screen.getByRole("button", {
			name: "Save",
		}) as HTMLButtonElement;
		expect(save.disabled).toBe(true);
		await user.clear(input);
		await user.type(input, "20");
		expect(save.disabled).toBe(false);
		await user.click(save);
		await waitFor(() =>
			expect(api.machines.storage.set.mutate).toHaveBeenCalledWith({
				reservePercent: 20,
			}),
		);
	});

	it("a value outside 5 to 50 says so and cannot be saved", async () => {
		const user = userEvent.setup();
		wrap(<VmPoolReserveCard />, "/settings/storage");
		const input = await screen.findByDisplayValue("10");
		await user.clear(input);
		await user.type(input, "60");
		expect(screen.getByText("Choose between 5 and 50 percent.")).toBeTruthy();
		expect(
			(
				screen.getByRole("button", {
					name: "Save",
				}) as HTMLButtonElement
			).disabled,
		).toBe(true);
		expect(api.machines.storage.set.mutate).not.toHaveBeenCalled();
	});
});

describe("MountCard", () => {
	it("unmounts a mounted share and shows the server's refusal when something uses it", async () => {
		const user = userEvent.setup();
		api.storage.mounts.unmount.mutate.mockRejectedValue(
			trpcError("Cannot unmount nas: a backup job runs", "CONFLICT"),
		);
		wrap(<MountCard mount={mount("nas", "mounted")} />);
		await user.click(await screen.findByRole("button", { name: "Unmount" }));
		expect(await screen.findByText(/a backup job runs/)).toBeTruthy();
		expect(api.storage.mounts.unmount.mutate).toHaveBeenCalledWith({
			name: "nas",
		});
	});

	it("offers Unmount anyway after a CONFLICT and sends force", async () => {
		const user = userEvent.setup();
		api.storage.mounts.unmount.mutate.mockRejectedValueOnce(
			trpcError("The share is busy: bash (pid 7)", "CONFLICT"),
		);
		api.storage.mounts.unmount.mutate.mockResolvedValue(
			mount("nas", "unmounted"),
		);
		wrap(<MountCard mount={mount("nas", "mounted")} />);
		expect(screen.queryByRole("button", { name: /Unmount anyway/ })).toBeNull();
		await user.click(await screen.findByRole("button", { name: "Unmount" }));
		await user.click(
			await screen.findByRole("button", { name: "Unmount anyway (unsafe)" }),
		);
		await waitFor(() =>
			expect(api.storage.mounts.unmount.mutate).toHaveBeenLastCalledWith({
				name: "nas",
				force: true,
			}),
		);
	});

	it("mounts an unmounted share", async () => {
		const user = userEvent.setup();
		api.storage.mounts.mount.mutate.mockResolvedValue(mount("off", "mounted"));
		wrap(<MountCard mount={mount("off", "unmounted")} />);
		await user.click(await screen.findByRole("button", { name: "Mount" }));
		await waitFor(() =>
			expect(api.storage.mounts.mount.mutate).toHaveBeenCalledWith({
				name: "off",
			}),
		);
	});

	it("removing asks first and shows the refusal in the dialog", async () => {
		const user = userEvent.setup();
		api.storage.mounts.remove.mutate.mockRejectedValue(
			trpcError("Cannot remove nas: the ISO folder uses it", "CONFLICT"),
		);
		wrap(<MountCard mount={mount("nas", "mounted")} />);
		await user.click(await screen.findByRole("button", { name: "Remove" }));
		const dialog = within(screen.getByRole("dialog"));
		expect(dialog.getByText(/Nothing is deleted on the NAS/)).toBeTruthy();
		expect(api.storage.mounts.remove.mutate).not.toHaveBeenCalled();
		await user.click(dialog.getByRole("button", { name: "Remove share" }));
		expect(await dialog.findByText(/the ISO folder uses it/)).toBeTruthy();
	});

	it("a foreign share has no buttons", async () => {
		wrap(
			<MountCard
				mount={mount("old", "unmounted", { foreign: true, purposes: [] })}
			/>,
		);
		await screen.findByText("Not set up by neod");
		expect(screen.queryByRole("button", { name: "Mount" })).toBeNull();
		expect(screen.queryByRole("button", { name: "Remove" })).toBeNull();
	});

	it("the purposes dialog offers docker only with docker.nas, but keeps one that is already set", async () => {
		const user = userEvent.setup();
		const { unmount } = wrap(
			<MountCard
				mount={mount("nas", "mounted", { purposes: ["iso"] })}
				features={["settings.storage"]}
			/>,
		);
		await user.click(await screen.findByRole("button", { name: "Edit" }));
		expect(screen.getByLabelText("ISO images")).toBeTruthy();
		expect(screen.getByLabelText("Backups")).toBeTruthy();
		expect(screen.queryByLabelText("Docker")).toBeNull();
		unmount();
		wrap(
			<MountCard
				mount={mount("nas", "mounted", { purposes: ["docker"] })}
				features={["settings.storage"]}
			/>,
		);
		await user.click(await screen.findByRole("button", { name: "Edit" }));
		expect((screen.getByLabelText("Docker") as HTMLInputElement).checked).toBe(
			true,
		);
	});

	it("saving purposes sends the chosen list", async () => {
		const user = userEvent.setup();
		api.storage.mounts.update.mutate.mockResolvedValue(mount("nas", "mounted"));
		wrap(<MountCard mount={mount("nas", "mounted", { purposes: ["iso"] })} />);
		await user.click(await screen.findByRole("button", { name: "Edit" }));
		await user.click(screen.getByLabelText("Backups"));
		await user.click(screen.getByRole("button", { name: "Save" }));
		await waitFor(() =>
			expect(api.storage.mounts.update.mutate).toHaveBeenCalledWith({
				name: "nas",
				patch: { purposes: ["iso", "backups"] },
			}),
		);
	});

	it("the Read-only checkbox sends readOnly only when it changed, and Save anyway sends force after a CONFLICT", async () => {
		const user = userEvent.setup();
		api.storage.mounts.update.mutate.mockRejectedValueOnce(
			trpcError("The share is busy: bash (pid 7)", "CONFLICT"),
		);
		api.storage.mounts.update.mutate.mockResolvedValue(mount("nas", "mounted"));
		wrap(
			<MountCard
				mount={mount("nas", "mounted", {
					purposes: ["iso"],
					spec: { ...mount("nas", "mounted").spec, readOnly: true },
				})}
			/>,
		);
		await user.click(await screen.findByRole("button", { name: "Edit" }));
		expect(
			(screen.getByLabelText("Read-only") as HTMLInputElement).checked,
		).toBe(true);
		await user.click(screen.getByLabelText("Read-only"));
		await user.click(screen.getByRole("button", { name: "Save" }));
		await waitFor(() =>
			expect(api.storage.mounts.update.mutate).toHaveBeenCalledWith({
				name: "nas",
				patch: { purposes: ["iso"], readOnly: false },
			}),
		);
		await user.click(
			await screen.findByRole("button", { name: "Save anyway (unsafe)" }),
		);
		await waitFor(() =>
			expect(api.storage.mounts.update.mutate).toHaveBeenLastCalledWith({
				name: "nas",
				patch: { purposes: ["iso"], readOnly: false },
				force: true,
			}),
		);
	});
});

describe("AddMountDialog", () => {
	const open = () =>
		wrap(<AddMountDialog features={["settings.storage"]} onClose={vi.fn()} />);

	it("defaults to NFS v3 and still offers 4.2, 4.1 and 4", async () => {
		open();
		const select = (await screen.findByLabelText(
			"NFS version",
		)) as HTMLSelectElement;
		expect(select.value).toBe("3");
		expect([...select.options].map((o) => o.value)).toEqual([
			"3",
			"4.2",
			"4.1",
			"4",
		]);
		// the default version is named for what it is, not for one maker; the tips fold away
		expect(
			screen.getByRole("option", { name: "NFS v3 (most NAS devices)" }),
		).toBeTruthy();
		expect(screen.queryByText(/Synology|QNAP/)).toBeNull();
		const tips = screen.getByText("Tips for NAS devices").closest("details");
		expect(tips?.open).toBe(false);
	});

	it("says how long mounting can take while Test or Add and mount runs", async () => {
		const user = userEvent.setup();
		let finish: (value: unknown) => void = () => {};
		api.storage.mounts.test.mutate.mockImplementation(
			() =>
				new Promise((resolve) => {
					finish = resolve;
				}),
		);
		open();
		await user.type(await screen.findByLabelText("Server"), "192.168.1.20");
		await user.type(screen.getByLabelText("Export path"), "/volume1/neo");
		await user.click(screen.getByRole("button", { name: "Test" }));
		expect(await screen.findByText("Mounting… up to 30 s")).toBeTruthy();
		expect(
			screen.getByRole("button", { name: "Test" }).getAttribute("aria-busy"),
		).toBe("true");
		finish({
			readable: true,
			writable: true,
			ownerUid: null,
			freeBytes: null,
			message: "Mounted",
		});
		await waitFor(() =>
			expect(screen.queryByText("Mounting… up to 30 s")).toBeNull(),
		);
	});

	it("explains each field that is wrong and sends nothing", async () => {
		const user = userEvent.setup();
		open();
		await user.clear(await screen.findByLabelText("Name"));
		await user.type(screen.getByLabelText("Name"), "My-NAS");
		await user.type(screen.getByLabelText("Server"), "a,b");
		await user.type(screen.getByLabelText("Export path"), "/a/../b");
		await user.click(screen.getByRole("button", { name: "Add and mount" }));
		expect(
			await screen.findByText(/lower-case letters and digits/),
		).toBeTruthy();
		expect(screen.getByText(/host name in lower case or an IPv4/)).toBeTruthy();
		expect(screen.getByText(/no “..”/)).toBeTruthy();
		expect(api.storage.mounts.add.mutate).not.toHaveBeenCalled();
		expect(api.storage.mounts.test.mutate).not.toHaveBeenCalled();
	});

	it("tests the share first and renders what the test found", async () => {
		const user = userEvent.setup();
		api.storage.mounts.test.mutate.mockResolvedValue({
			readable: true,
			writable: true,
			ownerUid: 1026,
			freeBytes: 800 * GB,
			message: "Mounted, read and written",
		});
		open();
		await user.type(await screen.findByLabelText("Server"), "192.168.1.20");
		await user.type(screen.getByLabelText("Export path"), "/volume1/neo");
		await user.click(screen.getByRole("button", { name: "Test" }));
		expect(await screen.findByText("The share works")).toBeTruthy();
		expect(
			screen.getByText(
				"Mounted, read and written · 800 GB free · files appear as user 1026",
			),
		).toBeTruthy();
		// The test uses the chosen (default) version.
		expect(api.storage.mounts.test.mutate).toHaveBeenCalledWith({
			server: "192.168.1.20",
			export: "/volume1/neo",
			version: "3",
		});
	});

	it("a share that is readable but not writable says so", async () => {
		const user = userEvent.setup();
		api.storage.mounts.test.mutate.mockResolvedValue({
			readable: true,
			writable: false,
			ownerUid: null,
			freeBytes: null,
			message: "neod can read the export but not write to it",
		});
		open();
		await user.type(await screen.findByLabelText("Server"), "nas.lan");
		await user.type(screen.getByLabelText("Export path"), "/x");
		await user.click(screen.getByRole("button", { name: "Test" }));
		expect(await screen.findByText("Readable, not writable")).toBeTruthy();
	});

	it("adds the share with the typed values, the version and the purposes", async () => {
		const user = userEvent.setup();
		const onClose = vi.fn();
		api.storage.mounts.add.mutate.mockResolvedValue(mount("nas", "mounted"));
		wrap(<AddMountDialog features={["settings.storage"]} onClose={onClose} />);
		await user.type(await screen.findByLabelText("Server"), "nas.lan");
		await user.type(screen.getByLabelText("Export path"), "/volume1/neo");
		await user.selectOptions(screen.getByLabelText("NFS version"), "4.1");
		await user.click(screen.getByLabelText("Backups"));
		await user.click(screen.getByRole("button", { name: "Add and mount" }));
		await waitFor(() =>
			expect(api.storage.mounts.add.mutate).toHaveBeenCalledWith({
				spec: {
					name: "nas",
					server: "nas.lan",
					export: "/volume1/neo",
					version: "4.1",
					readOnly: false,
				},
				purposes: ["backups"],
			}),
		);
		await waitFor(() => expect(onClose).toHaveBeenCalled());
	});

	it("the docker purpose appears only with docker.nas", async () => {
		const { unmount } = open();
		await screen.findByLabelText("Backups");
		expect(screen.queryByLabelText("Docker")).toBeNull();
		unmount();
		wrap(
			<AddMountDialog
				features={["settings.storage", "docker.nas"]}
				onClose={vi.fn()}
			/>,
		);
		expect(await screen.findByLabelText("Docker")).toBeTruthy();
	});

	it("a refusal of the server stays in the dialog", async () => {
		const user = userEvent.setup();
		const onClose = vi.fn();
		api.storage.mounts.add.mutate.mockRejectedValue(
			trpcError("A share named nas exists", "CONFLICT"),
		);
		wrap(<AddMountDialog onClose={onClose} />);
		await user.type(await screen.findByLabelText("Server"), "nas.lan");
		await user.type(screen.getByLabelText("Export path"), "/x");
		await user.click(screen.getByRole("button", { name: "Add and mount" }));
		expect(await screen.findByText("A share named nas exists")).toBeTruthy();
		expect(onClose).not.toHaveBeenCalled();
	});
});

function Probe() {
	const row = useNasRow();
	return row ? (
		<p data-tone={row.tone ?? ""}>
			{row.title}|{row.sub}|{row.value}
		</p>
	) : (
		<p>none</p>
	);
}

function PickerHarness({ onPick }: { onPick: (rel: string) => void }) {
	const [rel, setRel] = useState("");
	return <FolderPicker mount="nas" rel={rel} onRel={setRel} onPick={onPick} />;
}

describe("folder picker", () => {
	it("walks into a folder, back up, and picks the folder shown", async () => {
		api.storage.mounts.browse.query.mockImplementation(
			async ({ rel }: { rel: string }) =>
				rel === ""
					? [
							{ name: "isos", dir: true, sizeBytes: null },
							{ name: "a.iso", dir: false, sizeBytes: 2 * GB },
						]
					: [{ name: "linux", dir: true, sizeBytes: null }],
		);
		const onPick = vi.fn();
		const user = userEvent.setup();
		wrap(<PickerHarness onPick={onPick} />);
		await user.click(await screen.findByRole("button", { name: "isos" }));
		await screen.findByRole("button", { name: "linux" });
		const path = screen.getByRole("navigation", { name: "Path" });
		const crumbs = () =>
			within(path)
				.getAllByRole("button")
				.map((b) => b.textContent);
		expect(crumbs()).toEqual(["/mnt/neo/nas", "isos"]);
		await user.click(await screen.findByRole("button", { name: "linux" }));
		await user.click(screen.getByRole("button", { name: "Use this folder" }));
		expect(onPick).toHaveBeenCalledWith("isos/linux");
		await user.click(screen.getByRole("button", { name: "Parent folder" }));
		await waitFor(() => expect(crumbs()).toEqual(["/mnt/neo/nas", "isos"]));
	});

	it("a refused folder shows the reason and cannot be picked", async () => {
		api.storage.mounts.browse.query.mockRejectedValue(
			trpcError("CONFLICT", "The share is not answering"),
		);
		wrap(<PickerHarness onPick={vi.fn()} />);
		expect(await screen.findByText("Cannot open this folder")).toBeTruthy();
		expect(
			(
				screen.getByRole("button", {
					name: "Use this folder",
				}) as HTMLButtonElement
			).disabled,
		).toBe(true);
	});
});

describe("reachability rows", () => {
	it("no share is no row", async () => {
		wrap(<Probe />);
		expect(await screen.findByText("none")).toBeTruthy();
	});

	it("shares that answer give one NAS row with the free space", async () => {
		api.storage.mounts.list.query.mockResolvedValue([
			mount("nas", "mounted"),
			mount("two", "mounted"),
		]);
		wrap(<Probe />);
		expect(
			await screen.findByText("NAS|2 of 2 shares mounted|1.6 TB free"),
		).toBeTruthy();
	});

	it("a share that does not answer turns the row into a warning", async () => {
		api.storage.mounts.list.query.mockResolvedValue([
			mount("nas", "mounted"),
			mount("slow", "stalled"),
		]);
		wrap(<Probe />);
		const row = await screen.findByText("NAS|slow not answering|Not reachable");
		expect(row.getAttribute("data-tone")).toBe("warn");
	});

	it("the hook other features append to is called storageRows, with the NAS row first", () => {
		expect(storageRows.map((row) => [row.id, row.feature])).toEqual([
			["nas", "settings.storage"],
			// Disk > Drives is always there
			["drives", undefined],
			["data-disks", undefined],
		]);
	});

	it("the rows render in order and only with their feature", async () => {
		const rows: StorageRow[] = [
			{
				id: "one",
				feature: "settings.storage",
				useRow: () => ({
					icon: "hard-drive",
					title: "One",
					sub: "",
					value: "1",
				}),
			},
			{
				id: "off",
				feature: "settings.network",
				useRow: () => ({
					icon: "hard-drive",
					title: "Off",
					sub: "",
					value: "x",
				}),
			},
			{ id: "none", feature: "home", useRow: () => null },
			{
				id: "two",
				feature: "home",
				useRow: () => ({
					icon: "hard-drive",
					title: "Two",
					sub: "",
					value: "2",
				}),
			},
		];
		wrap(
			<ul>
				<StorageReachabilityRows
					rows={rows}
					render={(r) => (
						<li key={r.id}>
							{r.title}={r.value}
						</li>
					)}
				/>
			</ul>,
		);
		await screen.findByText("One=1");
		expect(screen.getAllByRole("listitem").map((li) => li.textContent)).toEqual(
			["One=1", "Two=2"],
		);
	});
});
