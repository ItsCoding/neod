import type { ICloudDestination } from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { type ComponentProps, type ReactNode, useState } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "@/components/ui/toast";
import { ConfirmProvider } from "@/features/auth/ConfirmDialog";
import { DestinationField } from "@/features/backups/icloud/DestinationField";
import { HostFolderPicker } from "@/features/backups/item/included/HostFolderPicker";
import { RemoteBrowser } from "@/features/backups/servers/RemoteBrowser";
import { FolderPicker } from "@/features/disk/storage/FolderPicker";
import { VolumeBrowserDialog } from "@/features/docker/lists/VolumeBrowserDialog";
import { NasPathPicker } from "@/features/docker/stack/NasPathPicker";
import { DirectoryPicker } from "@/features/docker/wizard/DirectoryPicker";
import { FolderSheet } from "@/features/store/wizard/FolderSheet";

const mocks = vi.hoisted(() => ({
	hostDirs: vi.fn(),
	shares: vi.fn(),
	shareDirs: vi.fn(),
	filesList: vi.fn(),
	remoteDirs: vi.fn(),
	cloudDirs: vi.fn(),
	cloudMake: vi.fn(),
	makeFolder: vi.fn(),
}));

// Marks every path bar and every list of rows a dialog draws with the shared parts, so that a copy of their markup does
// not count.
vi.mock("@/features/files/parts/FolderRows", async (original) => {
	const real = await original<typeof import("./FolderRows")>();
	return {
		...real,
		FolderRows: (props: ComponentProps<typeof real.FolderRows>) => (
			<div data-testid="folder-rows">
				<real.FolderRows {...props} />
			</div>
		),
	};
});
vi.mock("@/features/files/parts/PathCrumbs", async (original) => {
	const real = await original<typeof import("./PathCrumbs")>();
	return {
		...real,
		PathCrumbs: (props: ComponentProps<typeof real.PathCrumbs>) => (
			<div data-testid="path-crumbs">
				<real.PathCrumbs {...props} />
			</div>
		),
	};
});

vi.mock("@/lib/trpc", () => ({
	STALE: { live: 0, list: 0, static: 0 },
	trpcClient: {
		features: { list: { query: vi.fn().mockResolvedValue(["docker.nas"]) } },
		host: { info: { query: vi.fn().mockResolvedValue({ timeZone: "UTC" }) } },
		totp: { status: { query: vi.fn().mockResolvedValue({ enabled: false }) } },
		stacks: { paths: { browse: { query: mocks.hostDirs } } },
		catalog: { makeFolder: { mutate: mocks.makeFolder } },
		storage: {
			mounts: {
				list: { query: mocks.shares },
				browse: { query: mocks.shareDirs },
			},
		},
		files: {
			home: { query: vi.fn().mockResolvedValue({ home: "/home/user" }) },
			list: { query: mocks.filesList },
		},
		backups: {
			servers: { browse: { query: mocks.remoteDirs } },
			icloud: {
				folders: { query: mocks.cloudDirs },
				createFolder: { mutate: mocks.cloudMake },
			},
		},
		docker: {
			volumes: {
				files: {
					list: {
						query: vi.fn(async ({ path }: { path: string }) => ({
							volume: "app_data",
							path,
							truncated: false,
							unshown: 0,
							entries: [
								{
									name: "keys",
									type: "dir",
									size: 4096,
									mtime: 1_700_000_000_000,
									secret: false,
								},
							],
						})),
					},
				},
			},
		},
	},
}));

const under = (dir: string, name: string) =>
	dir === "/" ? `/${name}` : `${dir}/${name}`;

beforeEach(() => {
	vi.clearAllMocks();
	mocks.cloudDirs.mockImplementation(
		async ({ folder }: { folder: string }) => ({
			path: folder ? `/srv/icloud/${folder}` : "/srv/icloud",
			folders: folder === "" ? ["family"] : folder === "family" ? ["2026"] : [],
			disk: null,
		}),
	);
	mocks.cloudMake.mockResolvedValue({ jobId: "j1" });
	const location: Record<string, [string, boolean][]> = {
		"/mnt/neo/media": [
			["photos", true],
			["note.txt", false],
		],
		"/mnt/neo/media/photos": [["2026", true]],
		"/mnt/neo/media/photos/2026": [],
	};
	mocks.hostDirs.mockImplementation(async ({ dir }: { dir: string }) =>
		location[dir]
			? location[dir].map(([name, isDir]) => ({
					name,
					dir: isDir,
					sizeBytes: isDir ? null : 3,
					composeFile: null,
				}))
			: dir === "/srv/stacks/website"
				? [
						{ name: "config", dir: true, sizeBytes: null, composeFile: null },
						{ name: ".env", dir: false, sizeBytes: 312, composeFile: null },
						{
							name: "compose.yaml",
							dir: false,
							sizeBytes: 1946,
							composeFile: "compose.yaml",
						},
					]
				: [{ name: "website", dir: true, sizeBytes: null, composeFile: null }],
	);
	mocks.shares.mockResolvedValue([
		{
			spec: { name: "media", readOnly: false },
			status: { state: "mounted" },
			purposes: ["docker"],
		},
	]);
	mocks.shareDirs.mockImplementation(async ({ rel }: { rel: string }) =>
		rel === ""
			? [
					{ name: "photos", dir: true, sizeBytes: null },
					{ name: "a.iso", dir: false, sizeBytes: 2048 },
				]
			: rel === "photos"
				? [{ name: "2026", dir: true, sizeBytes: null }]
				: [{ name: "b.iso", dir: false, sizeBytes: 2048 }],
	);
	mocks.filesList.mockImplementation(async ({ path }: { path: string }) => ({
		path,
		entries:
			path === "/home/user"
				? [
						{ name: "photos", type: "dir", link: null },
						{ name: "nas", type: "symlink", link: { kind: "dir" } },
						{ name: "note.txt", type: "file", link: null },
					]
				: [],
	}));
	mocks.remoteDirs.mockImplementation(async (input: { path?: string }) => {
		const path = input.path ?? "/home/backup";
		return {
			path,
			parent: path === "/" ? null : path.slice(0, path.lastIndexOf("/")) || "/",
			truncated: false,
			folders: ["documents", "locked"].map((name) => ({
				name,
				path: under(path, name),
				readable: name !== "locked",
			})),
		};
	});
});

function wrap(node: ReactNode) {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	return render(
		<QueryClientProvider client={client}>
			<ToastProvider>
				<ConfirmProvider>{node}</ConfirmProvider>
			</ToastProvider>
		</QueryClientProvider>,
	);
}

/** The row of a folder (the old rows showed some names with a slash). */
const row = (name: string) =>
	screen.findByRole("button", { name: new RegExp(`^${name}/?$`) });

const button = (name: RegExp | string) => screen.getByRole("button", { name });

const up = () => button(/(^Up|Parent folder)$/);

function Nas({ onChange }: { onChange: (rel: string) => void }) {
	const [value, setValue] = useState({ share: "media", rel: "" });
	return (
		<NasPathPicker
			value={value}
			onChange={(next) => {
				onChange(next.rel);
				setValue(next);
			}}
		/>
	);
}

function Disk({ onPick }: { onPick: (rel: string) => void }) {
	const [rel, setRel] = useState("");
	return (
		<FolderPicker mount="media" rel={rel} onRel={setRel} onPick={onPick} />
	);
}

function Remote({
	onChange,
	taken,
}: {
	onChange: (paths: string[]) => void;
	taken?: string[];
}) {
	const [selected, setSelected] = useState<string[]>([]);
	return (
		<RemoteBrowser
			remote={{ id: "s1" as never }}
			selected={selected}
			taken={taken}
			onChange={(paths) => {
				onChange(paths);
				setSelected(paths);
			}}
		/>
	);
}

const media = {
	id: "nas:media",
	label: "Media",
	path: "/mnt/neo/media",
} as never;

const sheet = (props: { start?: string; onPick?: (rel: string) => void }) => (
	<FolderSheet
		location={media}
		start={props.start ?? ""}
		onPick={props.onPick ?? (() => {})}
		onClose={() => {}}
	/>
);

function Destination({
	start = "",
	onChange = () => {},
}: {
	start?: string;
	onChange?: (next: ICloudDestination) => void;
}) {
	const [value, setValue] = useState<ICloudDestination>({
		share: null,
		folder: start,
	});
	return (
		<DestinationField
			value={value}
			onChange={(next) => {
				onChange(next);
				setValue(next);
			}}
		/>
	);
}

const directory = (
	props: Partial<ComponentProps<typeof DirectoryPicker>> = {},
) => (
	<DirectoryPicker
		open
		onOpenChange={() => {}}
		start="/srv/stacks/website"
		onPick={() => {}}
		{...props}
	/>
);

describe("every folder dialog draws its path with PathCrumbs", () => {
	// BrowseTab is not here: its crumbs have names of their own (bind mounts, "Database dumps"), which PathCrumbs cannot say.
	// `rows`: the dialog's list is `FolderRows` too (the volume browser has a table with columns of its own)
	it.each<[string, () => ReactNode, string[], boolean, string | null]>([
		[
			"Choose a folder (Docker)",
			() => directory(),
			["/", "srv", "stacks", "website"],
			true,
			null,
		],
		[
			"NAS path (Docker)",
			() => <Nas onChange={() => {}} />,
			["/mnt/neo/media"],
			true,
			null,
		],
		[
			"folder of a share (Disk, image library)",
			() => <Disk onPick={() => {}} />,
			["/mnt/neo/media"],
			true,
			null,
		],
		[
			"folder of this host (Backups)",
			() => <HostFolderPicker onPick={() => {}} onClose={() => {}} />,
			["/", "home", "user"],
			true,
			null,
		],
		[
			"folders of a server (Backups)",
			() => <Remote onChange={() => {}} />,
			["/", "home", "backup"],
			true,
			null,
		],
		[
			"files of a volume (Docker)",
			() => <VolumeBrowserDialog volume="app_data" onClose={() => {}} />,
			["app_data", "keys"],
			false,
			"keys",
		],
		[
			"folder of a location (Store)",
			() => sheet({ start: "photos" }),
			["/mnt/neo/media", "photos"],
			true,
			null,
		],
		[
			"destination folder (Backups, iCloud and Takeout)",
			() => <Destination start="family" />,
			["/", "family"],
			true,
			null,
		],
	])("%s", async (_name, node, crumbs, rows, open) => {
		const user = userEvent.setup();
		wrap(node());
		if (open) await user.click(await row(open));
		await waitFor(() =>
			expect(
				within(screen.getByTestId("path-crumbs"))
					.getAllByRole("button")
					.map((b) => b.textContent),
			).toEqual(crumbs),
		);
		await waitFor(() =>
			expect(screen.queryAllByTestId("folder-rows")).toHaveLength(rows ? 1 : 0),
		);
	});
});

describe("the same clicks pick the same path", () => {
	it("Choose a folder: rows, Up and a crumb", async () => {
		const user = userEvent.setup();
		const onPick = vi.fn();
		wrap(directory({ onPick, requireCompose: false }));
		await user.click(await row("config"));
		await user.click(button("Select config"));
		expect(onPick).toHaveBeenLastCalledWith("/srv/stacks/website/config");
		await user.click(up());
		await user.click(button("Select website"));
		expect(onPick).toHaveBeenLastCalledWith("/srv/stacks/website");
		await user.click(button("srv"));
		await user.click(button("Select srv"));
		expect(onPick).toHaveBeenLastCalledWith("/srv");
	});

	it("Choose a folder: without a compose file the button is off, and a file is not a button", async () => {
		const user = userEvent.setup();
		wrap(directory());
		expect(await screen.findByText(".env")).toBeTruthy();
		expect((button("Select website") as HTMLButtonElement).disabled).toBe(
			false,
		);
		expect(screen.queryByRole("button", { name: /\.env/ })).toBeNull();
		await user.click(await row("config"));
		expect(
			await screen.findByText(
				"No docker-compose.yml or compose.yaml in this folder",
			),
		).toBeTruthy();
		expect((button("Select config") as HTMLButtonElement).disabled).toBe(true);
	});

	it("Choose a folder: at / nothing is listed and nothing is called empty", async () => {
		wrap(directory({ start: "/" }));
		await screen.findByRole("button", { name: "Select /" });
		expect(screen.queryByText("This folder is empty")).toBeNull();
		expect(mocks.hostDirs).not.toHaveBeenCalled();
	});

	it("NAS path: rows and crumbs give the path below the share", async () => {
		const user = userEvent.setup();
		const onChange = vi.fn();
		wrap(<Nas onChange={onChange} />);
		await user.click(await row("photos"));
		expect(onChange).toHaveBeenLastCalledWith("photos");
		await user.click(await row("2026"));
		expect(onChange).toHaveBeenLastCalledWith("photos/2026");
		await user.click(button(/^\/?photos$/));
		expect(onChange).toHaveBeenLastCalledWith("photos");
		await user.click(button("/mnt/neo/media"));
		expect(onChange).toHaveBeenLastCalledWith("");
		// only folders can be mounted: the share's files are not listed
		expect(screen.queryByText("a.iso")).toBeNull();
	});

	it("folder of a share: rows and Up; images are shown and are not buttons", async () => {
		const user = userEvent.setup();
		const onPick = vi.fn();
		wrap(<Disk onPick={onPick} />);
		expect(await screen.findByText("a.iso")).toBeTruthy();
		expect(screen.queryByRole("button", { name: /a\.iso/ })).toBeNull();
		await user.click(await row("photos"));
		await user.click(await row("2026"));
		await user.click(button("Use this folder"));
		expect(onPick).toHaveBeenLastCalledWith("photos/2026");
		// a folder with images and no folder in it says so
		expect(await screen.findByText("b.iso")).toBeTruthy();
		expect(screen.getByText("No folders here.")).toBeTruthy();
		await user.click(up());
		await user.click(button("Use this folder"));
		expect(onPick).toHaveBeenLastCalledWith("photos");
	});

	it("folder of this host: a row, Up and a typed path", async () => {
		const user = userEvent.setup();
		const onPick = vi.fn();
		wrap(<HostFolderPicker onPick={onPick} onClose={() => {}} />);
		// a link to a folder is offered, a file is not
		expect(await row("nas")).toBeTruthy();
		expect(screen.queryByText("note.txt")).toBeNull();
		await user.click(await row("photos"));
		await user.click(button("Use this folder"));
		expect(onPick).toHaveBeenLastCalledWith("/home/user/photos");
		await screen.findByText("There are no folders in here.");
		await user.click(up());
		await user.click(button("Use this folder"));
		expect(onPick).toHaveBeenLastCalledWith("/home/user");
		await user.clear(screen.getByLabelText("Folder"));
		await user.type(screen.getByLabelText("Folder"), "/srv/data");
		await user.click(button("Use this folder"));
		expect(onPick).toHaveBeenLastCalledWith("/srv/data");
	});

	it("folder of this host: a folder that cannot be listed says why", async () => {
		mocks.filesList.mockRejectedValue(new Error("permission denied"));
		wrap(<HostFolderPicker onPick={() => {}} onClose={() => {}} />);
		expect(await screen.findByText("Cannot list this folder")).toBeTruthy();
		expect(screen.getByRole("status").textContent).toMatch(
			/permission denied.*You can still type the path above\./,
		);
	});

	it("folders of a server: ticks, opening and Up", async () => {
		const user = userEvent.setup();
		const onChange = vi.fn();
		wrap(<Remote onChange={onChange} />);
		await user.click(
			await screen.findByRole("checkbox", {
				name: "Back up /home/backup/documents",
			}),
		);
		expect(onChange).toHaveBeenLastCalledWith(["/home/backup/documents"]);
		expect(
			(button("locked (not readable)") as HTMLButtonElement).disabled,
		).toBe(true);
		await user.click(await row("documents"));
		expect(
			await screen.findByRole("checkbox", {
				name: "Back up /home/backup/documents/documents",
			}),
		).toBeTruthy();
		expect(mocks.remoteDirs).toHaveBeenLastCalledWith(
			expect.objectContaining({ path: "/home/backup/documents" }),
		);
		await user.click(up());
		await screen.findByRole("checkbox", {
			name: "Back up /home/backup/documents",
		});
		expect(mocks.remoteDirs).toHaveBeenLastCalledWith(
			expect.objectContaining({ path: "/home/backup" }),
		);
	});

	it("folders of a server: a folder the item has is ticked and cannot be unticked", async () => {
		wrap(<Remote onChange={() => {}} taken={["/home/backup/documents"]} />);
		const box = (await screen.findByRole("checkbox", {
			name: "Back up /home/backup/documents",
		})) as HTMLInputElement;
		expect(box.checked).toBe(true);
		expect(box.disabled).toBe(true);
		expect(box.title).toBe("The item has this folder already.");
	});

	it("folder of a location: rows and crumbs give the path inside it, and never the location itself", async () => {
		const user = userEvent.setup();
		const onPick = vi.fn();
		wrap(sheet({ onPick }));
		const use = () => button("Use this folder") as HTMLButtonElement;
		await row("photos");
		expect(use().disabled).toBe(true);
		// a file is shown and cannot be chosen
		expect(screen.getByText("note.txt")).toBeTruthy();
		const file = screen.queryByRole("button", { name: /note\.txt/ });
		expect(file === null || (file as HTMLButtonElement).disabled).toBe(true);
		await user.click(await row("photos"));
		await user.click(use());
		expect(onPick).toHaveBeenLastCalledWith("photos");
		await user.click(await row("2026"));
		await user.click(use());
		expect(onPick).toHaveBeenLastCalledWith("photos/2026");
		await screen.findByText("Empty folder.");
		await user.click(button(/^(\/ )?photos$/));
		await user.click(use());
		expect(onPick).toHaveBeenLastCalledWith("photos");
		await user.click(button("/mnt/neo/media"));
		expect(use().disabled).toBe(true);
	});

	it("destination folder: rows, Up and a new folder give the path below the place", async () => {
		const user = userEvent.setup();
		const onChange = vi.fn();
		wrap(<Destination onChange={onChange} />);
		const chosen = () => onChange.mock.lastCall?.[0];
		expect(
			await screen.findByText("Open or make a folder for the archive."),
		).toBeTruthy();
		await user.click(await row("family"));
		expect(chosen()).toEqual({ share: null, folder: "family" });
		await user.click(await row("2026"));
		expect(chosen()).toEqual({ share: null, folder: "family/2026" });
		expect(await screen.findByText("/srv/icloud/family/2026")).toBeTruthy();
		await user.click(up());
		expect(chosen()).toEqual({ share: null, folder: "family" });
		await user.type(screen.getByLabelText("New folder in here"), "new");
		await user.click(button("Make folder"));
		await waitFor(() =>
			expect(chosen()).toEqual({ share: null, folder: "family/new" }),
		);
		expect(mocks.cloudMake).toHaveBeenCalledWith({
			share: null,
			folder: "family/new",
		});
		await user.click(up());
		await user.click(up());
		expect(chosen()).toEqual({ share: null, folder: "" });
	});

	it("destination folder: a crumb goes to that folder of the place, the first one to its top", async () => {
		const user = userEvent.setup();
		const onChange = vi.fn();
		wrap(<Destination start="family/2026" onChange={onChange} />);
		const chosen = () => onChange.mock.lastCall?.[0];
		await user.click(button("family"));
		expect(chosen()).toEqual({ share: null, folder: "family" });
		await user.click(button("/"));
		expect(chosen()).toEqual({ share: null, folder: "" });
	});

	it("destination folder: a folder that cannot be listed says why", async () => {
		mocks.cloudDirs.mockRejectedValue(new Error("not mounted"));
		wrap(<Destination />);
		expect(await screen.findByText("Cannot list this folder")).toBeTruthy();
		expect(screen.getByRole("status").textContent).toContain("not mounted");
	});
});

describe("a crumb hands out the folder it names", () => {
	it("folder of a share: a folder on the way, then the share itself", async () => {
		const user = userEvent.setup();
		const onPick = vi.fn();
		wrap(<Disk onPick={onPick} />);
		await user.click(await row("photos"));
		await user.click(await row("2026"));
		await user.click(button("photos"));
		await user.click(button("Use this folder"));
		expect(onPick).toHaveBeenLastCalledWith("photos");
		await user.click(button("/mnt/neo/media"));
		await user.click(button("Use this folder"));
		expect(onPick).toHaveBeenLastCalledWith("");
	});

	it("folder of this host: the folder of the crumb, in place of what was typed", async () => {
		const user = userEvent.setup();
		const onPick = vi.fn();
		wrap(<HostFolderPicker onPick={onPick} onClose={() => {}} />);
		await row("photos");
		await user.type(screen.getByLabelText("Folder"), "/typed");
		await user.click(button("home"));
		await user.click(button("Use this folder"));
		expect(onPick).toHaveBeenLastCalledWith("/home");
	});

	it("folders of a server: the folder of the crumb is listed, and its folders are ticked", async () => {
		const user = userEvent.setup();
		const onChange = vi.fn();
		wrap(<Remote onChange={onChange} />);
		await screen.findByRole("checkbox", {
			name: "Back up /home/backup/documents",
		});
		await user.click(button("home"));
		await user.click(
			await screen.findByRole("checkbox", {
				name: "Back up /home/documents",
			}),
		);
		expect(mocks.remoteDirs).toHaveBeenLastCalledWith(
			expect.objectContaining({ path: "/home" }),
		);
		expect(onChange).toHaveBeenLastCalledWith(["/home/documents"]);
	});
});

describe("a folder that cannot be listed", () => {
	it("NAS path: says why", async () => {
		mocks.shareDirs.mockRejectedValue(new Error("The share is not answering"));
		wrap(<Nas onChange={() => {}} />);
		const why = await screen.findByText("The share is not answering");
		expect(why.getAttribute("role")).toBe("alert");
		expect(screen.queryByText("No subfolders here.")).toBeNull();
	});

	it("Choose a folder: says why, and Select stays off", async () => {
		mocks.hostDirs.mockRejectedValue(new Error("permission denied"));
		wrap(directory());
		expect((await screen.findByRole("alert")).textContent).toBe(
			"permission denied",
		);
		expect((button("Select website") as HTMLButtonElement).disabled).toBe(true);
	});
});

describe("a folder that cannot be made", () => {
	it("folder of a location: says why, as an error", async () => {
		mocks.makeFolder.mockRejectedValue(new Error("the folder exists"));
		const user = userEvent.setup();
		wrap(sheet({}));
		await row("photos");
		await user.type(screen.getByLabelText("New folder"), "new");
		await user.click(button("Create"));
		const why = await screen.findByRole("alert");
		expect(why.textContent).toBe("the folder exists");
		expect(why.className).toBe("err");
	});
});

describe("the names of the lists", () => {
	it("folder of a share: the list is called what it holds", async () => {
		wrap(<Disk onPick={() => {}} />);
		expect(
			await screen.findByRole("list", { name: "Folders and images" }),
		).toBeTruthy();
	});
});
