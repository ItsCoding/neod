import type {
	ItemConfig,
	RemoteContainerView,
	RemoteProjectView,
	ServerPublicKey,
	ServerTestResult,
	ServerView,
} from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	createMemoryHistory,
	createRootRoute,
	createRouter,
	RouterProvider,
} from "@tanstack/react-router";
import { render, renderHook, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { TRPCClientError } from "@trpc/client";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DONE, GoOverrideContext } from "@/components/shell/nav";
import { ToastProvider } from "@/components/ui/toast";
import { ConfirmProvider } from "@/features/auth/ConfirmDialog";
import {
	confirmRows,
	copyText,
	initialDraft,
	inPlaceBlocker,
	inPlaceText,
	whatOptions,
	whatWords,
} from "../restore/model";
import { ServersCard } from "../settings/ServersCard";
import { item } from "../test-fixtures";
import { AddServerSheet } from "./AddServerSheet";
import { projectConfigOf, rightsWarnings, rightsWords } from "./model";
import { useServerRemoved } from "./queries";
import { ServerPage } from "./ServerPage";

const api = vi.hoisted(() => ({
	auth: { confirm: { mutate: vi.fn() } },
	totp: { status: { query: vi.fn() } },
	host: { info: { query: vi.fn() } },
	backups: {
		items: {
			defaults: { get: { query: vi.fn() } },
			list: { query: vi.fn() },
		},
		servers: {
			list: { query: vi.fn() },
			get: { query: vi.fn() },
			publicKey: { query: vi.fn() },
			test: { mutate: vi.fn() },
			trustHostKey: { mutate: vi.fn() },
			add: { mutate: vi.fn() },
			remove: { mutate: vi.fn() },
			browse: { query: vi.fn() },
			projects: { query: vi.fn() },
			containers: { query: vi.fn() },
			scan: { mutate: vi.fn() },
			stats: { query: vi.fn() },
			ignore: { mutate: vi.fn() },
			backUpFound: { mutate: vi.fn() },
		},
	},
}));
vi.mock("@/lib/trpc", () => ({ trpcClient: api }));

// a sheet in jsdom is slow when the machine is busy
vi.setConfig({ testTimeout: 20_000 });

const FP = `SHA256:${"A".repeat(43)}`;
const OTHER = `SHA256:${"B".repeat(43)}`;

const RIGHTS = {
	rsync: true,
	docker: true,
	dockerSudo: false,
	root: false,
	sudo: true,
};

const seen = (over: Partial<ServerTestResult> = {}): ServerTestResult => ({
	ok: false,
	reachable: true,
	hostKey: {
		type: "ssh-ed25519",
		fingerprint: FP as never,
		state: "new",
		stored: null,
	},
	authenticated: null,
	system: null,
	rights: null,
	error: null,
	...over,
});

const connected = (): ServerTestResult =>
	seen({
		ok: true,
		hostKey: {
			type: "ssh-ed25519",
			fingerprint: FP as never,
			state: "trusted",
			stored: null,
		},
		authenticated: true,
		system: "Debian GNU/Linux 12",
		rights: RIGHTS,
	});

const PROJECT: RemoteProjectView = {
	project: "authentik" as never,
	workingDir: "/srv/authentik" as never,
	services: [
		{ service: "db" as never, image: "postgres:16", running: true },
		{ service: "server" as never, image: "app:1", running: true },
	],
	volumes: [{ name: "authentik_db" as never, mountpoint: null }],
	bindMounts: [
		{ source: "/srv/media" as never, service: "server" as never },
		{ source: "/var/run/docker.sock" as never, service: "server" as never },
	],
	databases: [{ service: "db" as never, engine: "postgres" }],
	coolify: null,
	coolifyItself: false,
};

const BLOG: RemoteProjectView = {
	project: "m7x2r5vbt9d3f6h1j4n8p0qz" as never,
	workingDir: "/data/coolify/applications/m7x2r5vbt9d3f6h1j4n8p0qz" as never,
	services: [{ service: "web" as never, image: "nginx:1", running: true }],
	volumes: [
		{ name: "m7x2r5vbt9d3f6h1j4n8p0qz_data" as never, mountpoint: null },
	],
	bindMounts: [],
	databases: [],
	coolify: { resource: "blog", project: "home", environment: "production" },
	coolifyItself: false,
};

const COOLIFY: RemoteProjectView = {
	project: "coolify" as never,
	workingDir: "/data/coolify/source" as never,
	services: [
		{ service: "coolify" as never, image: "coolify:4", running: true },
	],
	volumes: [],
	bindMounts: [],
	databases: [],
	coolify: null,
	coolifyItself: true,
};

const NOTES_DB: RemoteContainerView = {
	name: "notes-db" as never,
	image: "postgres:16",
	running: true,
	volumes: [{ name: "notes_pg" as never, mountpoint: null }],
	bindMounts: [{ source: "/srv/notes" as never }],
	databases: [{ service: "notes-db" as never, engine: "postgres" }],
	coolify: null,
};

const ANALYTICS: RemoteContainerView = {
	name: "w6d3k9y2t5r8b1n4c7m0zxhq" as never,
	image: "postgres:16-alpine",
	running: false,
	volumes: [],
	bindMounts: [],
	databases: [],
	coolify: { resource: "analytics-db", project: "home", environment: "prod" },
};

const wrap = (ui: ReactNode) => {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	return render(
		<QueryClientProvider client={client}>
			<ToastProvider>
				<ConfirmProvider>{ui}</ConfirmProvider>
			</ToastProvider>
		</QueryClientProvider>,
	);
};

const KEY: ServerPublicKey = {
	available: true,
	publicKey: "ssh-ed25519 AAAAC3Nza neo-backups",
	fingerprint: FP,
	command:
		"echo 'restrict ssh-ed25519 AAAAC3Nza neo-backups' >> ~/.ssh/authorized_keys",
};

beforeEach(() => {
	vi.clearAllMocks();
	api.host.info.query.mockResolvedValue({ timeZone: "UTC" });
	api.backups.items.defaults.get.query.mockResolvedValue({
		"folders-servers": {
			at: "03:30",
			days: [],
			retention: { daily: 7, weekly: 4, monthly: 6 },
		},
	});
	api.backups.items.list.query.mockResolvedValue([]);
	api.backups.servers.list.query.mockResolvedValue({
		servers: [],
		localRsync: true,
		keyAvailable: true,
	});
	api.backups.servers.publicKey.query.mockResolvedValue(KEY);
	api.backups.servers.browse.query.mockResolvedValue({
		path: "/home/backup",
		parent: "/home",
		folders: [{ name: "data", path: "/home/backup/data", readable: true }],
		truncated: false,
	});
	api.backups.servers.projects.query.mockResolvedValue([PROJECT]);
	api.backups.servers.containers.query.mockResolvedValue([]);
	api.backups.servers.stats.query.mockResolvedValue({
		at: Date.now(),
		error: null,
		disks: [],
	});
});

describe("what a connection test says", () => {
	it("names the system and what neod may do", () => {
		expect(rightsWords(RIGHTS, "Debian GNU/Linux 12")).toEqual([
			"Debian GNU/Linux 12",
			"Passwordless sudo works",
			"Docker answers",
			"rsync is installed",
		]);
	});

	it("warns before folders are chosen when docker or root is missing", () => {
		const none = seen({
			rights: { ...RIGHTS, docker: false, sudo: false },
		});
		const text = rightsWarnings(none).join(" ");
		expect(text).toContain(
			"compose projects and containers cannot be backed up",
		);
		expect(text).toContain("volumes");
		expect(rightsWarnings(connected())).toEqual([]);
	});
});

describe("a compose project as the configuration that is saved", () => {
	it("backs up what is found, leaves sockets and unusable paths out, stops nothing, runs nothing", () => {
		const c = projectConfigOf(PROJECT);
		expect(c.volumes).toEqual([{ name: "authentik_db", enabled: true }]);
		expect(c.bindMounts).toEqual([{ source: "/srv/media", enabled: true }]);
		expect(c.projectDir).toEqual({ path: "/srv/authentik", enabled: true });
		expect(c.stopDuringBackup).toBe(false);
		expect(c.commands).toEqual({});
		expect(c.dumps).toEqual([
			{ service: "db", engine: "postgres", enabled: true },
		]);
	});
});

describe("Add a server", () => {
	it("looks at the host key first, backs up only what is picked and sends no secret", async () => {
		const user = userEvent.setup();
		api.backups.servers.test.mutate
			.mockResolvedValueOnce(seen())
			.mockResolvedValueOnce(connected());
		api.backups.servers.add.mutate.mockResolvedValue({
			server: { id: "srv-0123456789ab", name: "example-server" },
			started: [],
		});
		const onOpenChange = vi.fn();
		wrap(<AddServerSheet open onOpenChange={onOpenChange} />);

		// it starts empty, with neo's key shown as the one line that adds it
		const name = await screen.findByLabelText("Name in neod");
		expect((name as HTMLInputElement).value).toBe("");
		expect(
			(await screen.findAllByText(/authorized_keys/)).length,
		).toBeGreaterThan(0);
		const next = screen.getByRole("button", { name: "Next" });
		expect(
			next.getAttribute("aria-disabled") ?? next.getAttribute("disabled"),
		).not.toBeNull();

		await user.type(name, "example-server");
		await user.type(screen.getByLabelText("Address"), "backup.example.org");
		await user.clear(screen.getByLabelText("User"));
		await user.type(screen.getByLabelText("User"), "backup");
		await user.click(
			screen.getByRole("button", { name: "Test the connection" }),
		);

		// the first look does not log in: the fingerprint is shown for the owner to trust
		expect(await screen.findByTestId("bk-host-fp")).toHaveProperty(
			"textContent",
			FP,
		);
		expect(api.backups.servers.test.mutate).toHaveBeenCalledWith({
			address: "backup.example.org",
			port: 22,
			user: "backup",
		});
		await user.click(
			screen.getByRole("button", { name: "Trust this key and test" }),
		);
		expect(await screen.findByText("Connected as backup")).toBeTruthy();
		expect(api.backups.servers.test.mutate).toHaveBeenLastCalledWith({
			address: "backup.example.org",
			port: 22,
			user: "backup",
			trustedFingerprint: FP,
		});

		await user.click(screen.getByRole("button", { name: "Next" }));
		// step 2 starts with nothing picked
		expect(await screen.findByText("Docker compose projects")).toBeTruthy();
		await user.click(
			await screen.findByRole("checkbox", { name: /authentik/ }),
		);
		await user.click(
			await screen.findByRole("checkbox", {
				name: "Back up /home/backup/data",
			}),
		);
		await user.click(screen.getByRole("button", { name: "Next" }));
		expect(await screen.findByText("Check and confirm")).toBeTruthy();
		await user.click(screen.getByRole("button", { name: "Add the server" }));

		await waitFor(() =>
			expect(api.backups.servers.add.mutate).toHaveBeenCalledTimes(1),
		);
		const sent = api.backups.servers.add.mutate.mock.calls[0]?.[0];
		expect(sent).toMatchObject({
			name: "example-server",
			address: "backup.example.org",
			port: 22,
			user: "backup",
			trustedFingerprint: FP,
			folders: { paths: ["/home/backup/data"], excludes: [] },
			backupNow: true,
		});
		expect(sent.projects).toHaveLength(1);
		expect(sent.projects[0]).toMatchObject({
			project: "authentik",
			stopDuringBackup: false,
			dumps: [{ service: "db", engine: "postgres", enabled: true }],
		});
		expect(JSON.stringify(sent)).not.toMatch(/PRIVATE KEY|password/i);
		await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
	});

	it("says why a test failed and does not go on", async () => {
		const user = userEvent.setup();
		api.backups.servers.test.mutate
			.mockResolvedValueOnce(seen())
			.mockResolvedValueOnce(
				seen({
					authenticated: false,
					hostKey: {
						type: "ssh-ed25519",
						fingerprint: FP as never,
						state: "trusted",
						stored: null,
					},
					error: "Permission denied (publickey)",
				}),
			);
		wrap(<AddServerSheet open onOpenChange={vi.fn()} />);
		await user.type(
			await screen.findByLabelText("Name in neod"),
			"down-server",
		);
		await user.type(screen.getByLabelText("Address"), "down.example.org");
		await user.type(screen.getByLabelText("User"), "backup");
		await user.click(
			screen.getByRole("button", { name: "Test the connection" }),
		);
		await user.click(
			await screen.findByRole("button", { name: "Trust this key and test" }),
		);
		expect(await screen.findByText("Could not connect")).toBeTruthy();
		expect(screen.getByText(/Permission denied \(publickey\)/)).toBeTruthy();
		const next = screen.getByRole("button", { name: "Next" });
		expect(
			next.getAttribute("aria-disabled") ?? next.getAttribute("disabled"),
		).not.toBeNull();
	});

	it("shows the command that turns the vault on when it is off, and does not test", async () => {
		api.backups.servers.publicKey.query.mockResolvedValue({
			available: false,
			publicKey: null,
			fingerprint: null,
			command: null,
		});
		wrap(<AddServerSheet open onOpenChange={vi.fn()} />);
		expect(await screen.findByText(/sudo neo secrets init/)).toBeTruthy();
		expect(
			screen
				.getByRole("button", { name: "Test the connection" })
				.getAttribute("aria-disabled") ??
				screen
					.getByRole("button", { name: "Test the connection" })
					.getAttribute("disabled"),
		).not.toBeNull();
	});
});

const SAVED: ServerView = {
	id: "srv-0123456789ab",
	name: "example-server",
	address: "backup.example.org",
	port: 22,
	user: "backup",
	hostKey: { type: "ssh-ed25519", fingerprint: FP as never },
	system: "Debian GNU/Linux 12",
	rights: RIGHTS,
	lastTest: { at: Date.now() - 3_600_000, ok: true, error: null },
	items: ["srv-0123456789ab-folders"],
	scan: null,
};

describe("the details of a server", () => {
	beforeEach(() => {
		api.backups.servers.get.query.mockResolvedValue(SAVED);
		api.backups.items.list.query.mockResolvedValue([
			item({
				id: "srv-0123456789ab-folders",
				kind: "server-folders",
				name: "example-server › Folders",
				group: "server:srv-0123456789ab",
			}),
		]);
	});

	it("shows the address, the key's fingerprint and what it backs up, never a private key", async () => {
		wrap(<ServerPage serverId="srv-0123456789ab" />);
		expect(
			await screen.findByText("backup@backup.example.org:22"),
		).toBeTruthy();
		expect(await screen.findByText("example-server › Folders")).toBeTruthy();
		expect(screen.getByText(`${FP} (ssh-ed25519)`)).toBeTruthy();
		expect(document.body.textContent).not.toMatch(/PRIVATE KEY/);
	});

	it("refuses a changed host key until the owner replaces it on purpose", async () => {
		const user = userEvent.setup();
		api.backups.servers.test.mutate.mockResolvedValue(
			seen({
				hostKey: {
					type: "ssh-ed25519",
					fingerprint: OTHER as never,
					state: "changed",
					stored: FP as never,
				},
				error: "its host key changed",
			}),
		);
		api.backups.servers.trustHostKey.mutate.mockResolvedValue(SAVED);
		wrap(<ServerPage serverId="srv-0123456789ab" />);
		await user.click(
			await screen.findByRole("button", { name: "Test the connection" }),
		);
		expect(
			await screen.findByText("The server's host key changed"),
		).toBeTruthy();
		expect(api.backups.servers.trustHostKey.mutate).not.toHaveBeenCalled();
		api.backups.servers.test.mutate.mockResolvedValue(connected());
		await user.click(
			screen.getByRole("button", { name: "Replace the host key" }),
		);
		await waitFor(() =>
			expect(api.backups.servers.trustHostKey.mutate).toHaveBeenCalledWith({
				id: "srv-0123456789ab",
				fingerprint: OTHER,
			}),
		);
	});

	it("removes the server only after its name is typed", async () => {
		const user = userEvent.setup();
		api.backups.servers.remove.mutate.mockResolvedValue({ ok: true });
		// a real router, to see that leaving the page of the removed server is marked as done
		const router = createRouter({
			routeTree: createRootRoute({
				component: () => <ServerPage serverId="srv-0123456789ab" />,
			}),
			history: createMemoryHistory({ initialEntries: ["/backups/server/x"] }),
		});
		wrap(<RouterProvider router={router} />);
		await user.click(
			await screen.findByRole("button", { name: "Remove server…" }),
		);
		const confirm = await screen.findByRole("button", {
			name: "Remove server",
		});
		expect(
			confirm.getAttribute("aria-disabled") ?? confirm.getAttribute("disabled"),
		).not.toBeNull();
		await user.type(
			screen.getByRole("textbox", { name: /Type example-server/ }),
			"example-server",
		);
		await user.click(confirm);
		await waitFor(() =>
			expect(api.backups.servers.remove.mutate).toHaveBeenCalledWith({
				id: "srv-0123456789ab",
				confirm: "example-server",
			}),
		);
		await waitFor(() =>
			expect(router.history.location.pathname).toBe("/backups"),
		);
		expect(router.history.location.state).toMatchObject(DONE);
	});
});

describe("restoring an item of a server says what the server does", () => {
	const folders = item({
		id: "srv-0123456789ab-folders",
		kind: "server-folders",
		name: "example-server › Folders",
		group: "server:srv-0123456789ab",
	});
	const project = item({
		id: "srv-0123456789ab-p1",
		kind: "server-project",
		name: "example-server › authentik",
		group: "server:srv-0123456789ab",
	});
	const projectConfig: ItemConfig = {
		kind: "server-project",
		project: "authentik" as never,
		volumes: [{ name: "authentik_db" as never, enabled: true }],
		bindMounts: [],
		projectDir: { path: "/srv/authentik" as never, enabled: true },
		stopDuringBackup: true,
		commands: {},
	};

	it("a copy lands next to the original on the server, an in-place restore renames the old content first", () => {
		const what = { kind: "whole" } as const;
		expect(copyText(folders, what)).toContain("<path>.neo-restored-<date>");
		expect(copyText(folders, what)).toContain("originals are not touched");
		expect(inPlaceText(folders, what)).toContain(
			"<path>.neo-before-restore-<date>",
		);
		expect(inPlaceText(project, what)).toContain(
			"stopped first and started again",
		);
		expect(inPlaceText(folders, what)).not.toContain(
			"stopped first and started again",
		);
		expect(copyText(folders, what)).not.toMatch(/restore area|Docker/);
	});

	it("a project offers its volumes and its folder; the typed name is the item's", () => {
		const options = whatOptions(project, projectConfig);
		expect(options.map((o) => o.id)).toEqual([
			"whole",
			"volume:authentik_db",
			"project-dir",
		]);
		const draft = {
			...initialDraft(project, { pointId: "p" }),
			mode: "in-place" as const,
		};
		const rows = confirmRows(project, draft, "today");
		expect(rows.find(([k]) => k === "Old content")?.[1]).toContain(
			"neo-before-restore",
		);
	});

	it("in place is not offered for a system folder or for an item that leaves parts out", () => {
		const system: ItemConfig = {
			kind: "server-folders",
			paths: ["/etc" as never],
			excludes: [],
		};
		expect(inPlaceBlocker(folders, system)).toContain("/etc");
		const left: ItemConfig = {
			kind: "server-folders",
			paths: ["/srv/data" as never],
			excludes: ["*.tmp"],
		};
		expect(inPlaceBlocker(folders, left)).toContain("exclude patterns");
		const ok: ItemConfig = {
			kind: "server-folders",
			paths: ["/srv/data" as never],
			excludes: [],
		};
		expect(inPlaceBlocker(folders, ok)).toBeNull();
	});
});

describe("the items of a server that was removed", () => {
	const hook = (group: string) => {
		const client = new QueryClient({
			defaultOptions: { queries: { retry: false } },
		});
		return renderHook(() => useServerRemoved({ group }), {
			wrapper: ({ children }: { children: ReactNode }) => (
				<QueryClientProvider client={client}>{children}</QueryClientProvider>
			),
		});
	};

	it("are marked when no saved server has their group; the items of a server that is there are not", async () => {
		api.backups.servers.list.query.mockResolvedValue({
			servers: [SAVED],
			localRsync: true,
			keyAvailable: true,
		});
		const there = hook(`server:${SAVED.id}`);
		const gone = hook("server:srv-aaaaaaaaaaaa");
		await waitFor(() =>
			expect(api.backups.servers.list.query).toHaveBeenCalled(),
		);
		await waitFor(() => expect(gone.result.current).toBe(true));
		expect(there.result.current).toBe(false);
		// an item that is not a server's is never marked, and nothing is marked before the list is known
		expect(hook("stacks").result.current).toBe(false);
	});
});

describe("Coolify names and Back up everything found in the Add a server sheet", () => {
	const toWhatStep = async (user: ReturnType<typeof userEvent.setup>) => {
		api.backups.servers.test.mutate
			.mockResolvedValueOnce(seen())
			.mockResolvedValueOnce(connected());
		api.backups.servers.projects.query.mockResolvedValue([
			PROJECT,
			COOLIFY,
			BLOG,
		]);
		wrap(<AddServerSheet open onOpenChange={vi.fn()} />);
		await user.type(await screen.findByLabelText("Name in neod"), "home");
		await user.type(screen.getByLabelText("Address"), "backup.example.org");
		await user.type(screen.getByLabelText("User"), "backup");
		await user.click(
			screen.getByRole("button", { name: "Test the connection" }),
		);
		await user.click(
			await screen.findByRole("button", { name: "Trust this key and test" }),
		);
		await screen.findByText("Connected as backup");
		await user.click(screen.getByRole("button", { name: "Next" }));
		await screen.findByText("Docker compose projects");
	};

	it("shows the app's name as the title, Coolify's project and environment under it, the compose ID dimmed", async () => {
		const user = userEvent.setup();
		await toWhatStep(user);
		const list = await screen.findByTestId("bk-remote-projects");
		const blog = await screen.findByRole("checkbox", { name: /blog/ });
		const row = blog.closest("label") as HTMLElement;
		expect(row.textContent).toContain("blog");
		expect(row.textContent).toContain("Coolify · home / production");
		const id = row.querySelector("[data-testid=bk-project-id]");
		expect(id?.textContent).toBe("m7x2r5vbt9d3f6h1j4n8p0qz");
		expect(id?.className).toContain("dim");
		// Coolify's own project is called so; a plain project shows only itself
		const itself = (
			await screen.findByRole("checkbox", { name: /Coolify itself/ })
		).closest("label") as HTMLElement;
		expect(
			itself.querySelector("[data-testid=bk-project-id]")?.textContent,
		).toBe("coolify");
		const plain = (
			await screen.findByRole("checkbox", { name: /authentik/ })
		).closest("label") as HTMLElement;
		expect(plain.querySelector("[data-testid=bk-project-id]")).toBeNull();
		expect(list.querySelectorAll("input[type=checkbox]")).toHaveLength(3);
	});

	it("one button ticks everything found, as ticking each would, and the last step names them as shown", async () => {
		const user = userEvent.setup();
		api.backups.servers.add.mutate.mockResolvedValue({
			server: { id: "srv-0123456789ab", name: "home" },
			started: [],
		});
		await toWhatStep(user);
		const all = await screen.findByRole("button", {
			name: "Back up everything found (3)",
		});
		await user.click(all);
		for (const box of await screen.findAllByRole("checkbox", {
			name: /authentik|blog|Coolify itself/,
		}))
			expect((box as HTMLInputElement).checked).toBe(true);
		// nothing is left to tick
		expect(
			screen
				.getByRole("button", { name: "Back up everything found (3)" })
				.getAttribute("aria-disabled"),
		).toBe("true");
		await user.click(screen.getByRole("button", { name: "Next" }));
		expect(await screen.findByText("Check and confirm")).toBeTruthy();
		expect(
			screen.getByText(
				/authentik \(with a database dump\), Coolify itself, blog/,
			),
		).toBeTruthy();
		await user.click(screen.getByRole("button", { name: "Add the server" }));
		await waitFor(() =>
			expect(api.backups.servers.add.mutate).toHaveBeenCalledTimes(1),
		);
		const sent = api.backups.servers.add.mutate.mock.calls[0]?.[0];
		expect(
			sent.projects.map((p: { project: string }) => p.project).sort(),
		).toEqual(["authentik", "coolify", "m7x2r5vbt9d3f6h1j4n8p0qz"]);
		expect(sent.projects).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					project: "authentik",
					volumes: [{ name: "authentik_db", enabled: true }],
					bindMounts: [{ source: "/srv/media", enabled: true }],
					projectDir: { path: "/srv/authentik", enabled: true },
					dumps: [{ service: "db", engine: "postgres", enabled: true }],
					stopDuringBackup: false,
					commands: {},
				}),
			]),
		);
	});

	it("keeps what was ticked by hand and ticks the rest", async () => {
		const user = userEvent.setup();
		await toWhatStep(user);
		await user.click(await screen.findByRole("checkbox", { name: /blog/ }));
		await user.click(
			screen.getByRole("button", { name: "Back up everything found (3)" }),
		);
		const boxes = await screen.findAllByRole("checkbox", {
			name: /authentik|blog|Coolify itself/,
		});
		expect(boxes.map((b) => (b as HTMLInputElement).checked)).toEqual([
			true,
			true,
			true,
		]);
	});
});

describe("what is not backed up, in the details of a server", () => {
	const scanned = (over: Partial<NonNullable<ServerView["scan"]>> = {}) => ({
		...SAVED,
		scan: {
			at: Date.now() - 2 * 3_600_000,
			error: null,
			new: [
				{
					kind: "project" as const,
					name: "m7x2r5vbt9d3f6h1j4n8p0qz",
					title: "blog",
					subtitle: "Coolify · home / production",
				},
				{
					kind: "project" as const,
					name: "coolify",
					title: "Coolify itself",
					subtitle: null,
				},
			],
			ignored: [
				{
					kind: "project" as const,
					name: "old-thing",
					title: "old-thing",
					subtitle: null,
				},
			],
			...over,
		},
	});
	const open = () => wrap(<ServerPage serverId="srv-0123456789ab" />);
	beforeEach(() => {
		api.backups.items.list.query.mockResolvedValue([]);
	});

	it("a server that was never scanned says so, and Scan now scans it", async () => {
		const user = userEvent.setup();
		api.backups.servers.get.query.mockResolvedValue(SAVED);
		api.backups.servers.scan.mutate.mockResolvedValue(scanned());
		open();
		expect(await screen.findByText("Not scanned yet.")).toBeTruthy();
		await user.click(screen.getByRole("button", { name: "Scan now" }));
		await waitFor(() =>
			expect(api.backups.servers.scan.mutate).toHaveBeenCalledWith({
				id: "srv-0123456789ab",
			}),
		);
	});

	it("lists the new ones with Coolify's names, each with Back up and Ignore, and when it looked", async () => {
		api.backups.servers.get.query.mockResolvedValue(scanned());
		open();
		const list = await screen.findByTestId("bk-found-new");
		const rows = list.querySelectorAll("[data-testid=bk-found]");
		expect(rows).toHaveLength(2);
		expect(rows[0]?.textContent).toContain("blog");
		expect(rows[0]?.textContent).toContain("Coolify · home / production");
		expect(rows[0]?.textContent).toContain("m7x2r5vbt9d3f6h1j4n8p0qz");
		expect(rows[1]?.textContent).toContain("Coolify itself");
		expect(screen.getByText(/Last scan 2 hours ago/)).toBeTruthy();
		expect(screen.getByRole("button", { name: "Back up blog" })).toBeTruthy();
		expect(screen.getByRole("button", { name: "Ignore blog" })).toBeTruthy();
	});

	it("Back up makes an item of that one; Back up everything found makes all of the new ones", async () => {
		const user = userEvent.setup();
		api.backups.servers.get.query.mockResolvedValue(scanned());
		api.backups.servers.backUpFound.mutate.mockResolvedValue({
			server: SAVED,
			started: [],
		});
		open();
		await user.click(
			await screen.findByRole("button", { name: "Back up blog" }),
		);
		await waitFor(() =>
			expect(api.backups.servers.backUpFound.mutate).toHaveBeenCalledWith({
				id: "srv-0123456789ab",
				names: [{ kind: "project", name: "m7x2r5vbt9d3f6h1j4n8p0qz" }],
				backupNow: true,
			}),
		);
		await user.click(
			await screen.findByRole("button", {
				name: "Back up everything found (2)",
			}),
		);
		await waitFor(() =>
			expect(api.backups.servers.backUpFound.mutate).toHaveBeenLastCalledWith({
				id: "srv-0123456789ab",
				backupNow: true,
			}),
		);
	});

	it("the toast tells what the server made now: nothing, when it was backed up in the meantime", async () => {
		const user = userEvent.setup();
		api.backups.servers.get.query.mockResolvedValue(scanned());
		api.backups.servers.backUpFound.mutate.mockResolvedValue({
			server: SAVED,
			started: [],
			made: [],
		});
		open();
		await user.click(
			await screen.findByRole("button", {
				name: "Back up everything found (2)",
			}),
		);
		expect(
			await screen.findByText(/Nothing new to add: it is backed up already/),
		).toBeTruthy();
		expect(screen.queryByText(/first backups are running/)).toBeNull();
	});

	it("Ignore puts it away; the ignored one has Undo", async () => {
		const user = userEvent.setup();
		api.backups.servers.get.query.mockResolvedValue(scanned());
		api.backups.servers.ignore.mutate.mockResolvedValue(SAVED);
		open();
		await user.click(
			await screen.findByRole("button", { name: "Ignore Coolify itself" }),
		);
		await waitFor(() =>
			expect(api.backups.servers.ignore.mutate).toHaveBeenCalledWith({
				id: "srv-0123456789ab",
				entry: { kind: "project", name: "coolify" },
				ignore: true,
			}),
		);
		await user.click(
			await screen.findByRole("button", { name: "Stop ignoring old-thing" }),
		);
		await waitFor(() =>
			expect(api.backups.servers.ignore.mutate).toHaveBeenLastCalledWith({
				id: "srv-0123456789ab",
				entry: { kind: "project", name: "old-thing" },
				ignore: false,
			}),
		);
	});

	it("a failed scan says why and keeps the list; nothing new says that everything is covered", async () => {
		api.backups.servers.get.query.mockResolvedValue(
			scanned({ error: "The SSH user cannot use docker on that server" }),
		);
		open();
		expect(
			await screen.findByText(
				/Last scan failed: The SSH user cannot use docker on that server/,
			),
		).toBeTruthy();
		expect(screen.getByTestId("bk-found-new")).toBeTruthy();
	});

	it("a scan that worked but could not read a container in full says which, and is no failure", async () => {
		api.backups.servers.get.query.mockResolvedValue(
			scanned({ warning: "1 container could not be read in full: web-1" }),
		);
		open();
		expect(
			await screen.findByText(
				/1 container could not be read in full: web-1\. Docker on the server/,
			),
		).toBeTruthy();
		expect(screen.queryByText(/Last scan failed/)).toBeNull();
		expect(screen.getByTestId("bk-found-new")).toBeTruthy();
	});

	it("nothing new, nothing failed: everything is backed up or ignored, and there is no Back up everything button", async () => {
		api.backups.servers.get.query.mockResolvedValue(
			scanned({ new: [], ignored: [] }),
		);
		open();
		expect(
			await screen.findByText("Everything found is backed up or ignored."),
		).toBeTruthy();
		expect(
			screen.queryByRole("button", { name: /Back up everything/ }),
		).toBeNull();
		expect(screen.queryByTestId("bk-found-ignored")).toBeNull();
	});
});

describe("the link of the message about new projects", () => {
	it("goes to the server's page, which shows what the scan found", async () => {
		api.backups.servers.list.query.mockResolvedValue({
			servers: [SAVED],
			localRsync: true,
			keyAvailable: true,
		});
		api.backups.servers.get.query.mockResolvedValue({
			...SAVED,
			scan: {
				at: Date.now(),
				error: null,
				new: [
					{
						kind: "project",
						name: "coolify",
						title: "Coolify itself",
						subtitle: null,
					},
				],
				ignored: [],
			},
		});
		api.backups.items.list.query.mockResolvedValue([]);
		wrap(<ServerPage serverId="srv-0123456789ab" />);
		expect(await screen.findByTestId("bk-server-details")).toBeTruthy();
		expect(await screen.findByTestId("bk-found-new")).toBeTruthy();
	});
});

describe("containers Compose did not start, in the Add a server sheet", () => {
	const toWhatStep = async (user: ReturnType<typeof userEvent.setup>) => {
		api.backups.servers.test.mutate
			.mockResolvedValueOnce(seen())
			.mockResolvedValueOnce(connected());
		api.backups.servers.projects.query.mockResolvedValue([PROJECT]);
		api.backups.servers.containers.query.mockResolvedValue([
			NOTES_DB,
			ANALYTICS,
		]);
		wrap(<AddServerSheet open onOpenChange={vi.fn()} />);
		await user.type(await screen.findByLabelText("Name in neod"), "home");
		await user.type(screen.getByLabelText("Address"), "backup.example.org");
		await user.type(screen.getByLabelText("User"), "backup");
		await user.click(
			screen.getByRole("button", { name: "Test the connection" }),
		);
		await user.click(
			await screen.findByRole("button", { name: "Trust this key and test" }),
		);
		await screen.findByText("Connected as backup");
		await user.click(screen.getByRole("button", { name: "Next" }));
		await screen.findByText("Other containers");
	};

	it("lists them after the projects: a Coolify one by its resource with Coolify's names, the others by name and image", async () => {
		const user = userEvent.setup();
		await toWhatStep(user);
		const list = await screen.findByTestId("bk-remote-containers");
		expect(list.querySelectorAll("input[type=checkbox]")).toHaveLength(2);
		const plain = (
			await screen.findByRole("checkbox", { name: /notes-db/ })
		).closest("label") as HTMLElement;
		expect(plain.textContent).toContain("postgres:16");
		expect(plain.textContent).toContain("Running");
		expect(plain.textContent).toContain("Database found: Postgres (notes-db)");
		// the name equals the title: it is not repeated
		expect(plain.querySelector("[data-testid=bk-container-id]")).toBeNull();
		const coolify = (
			await screen.findByRole("checkbox", { name: /analytics-db/ })
		).closest("label") as HTMLElement;
		expect(coolify.textContent).toContain("Coolify · home / prod");
		expect(coolify.textContent).toContain("Stopped");
		expect(
			coolify.querySelector("[data-testid=bk-container-id]")?.textContent,
		).toBe("w6d3k9y2t5r8b1n4c7m0zxhq");
	});

	it("one button ticks projects and containers together; the container goes to the server as everything ticked", async () => {
		const user = userEvent.setup();
		api.backups.servers.add.mutate.mockResolvedValue({
			server: { id: "srv-0123456789ab", name: "home" },
			started: [],
		});
		await toWhatStep(user);
		await user.click(
			await screen.findByRole("button", {
				name: "Back up everything found (3)",
			}),
		);
		for (const box of await screen.findAllByRole("checkbox", {
			name: /authentik|notes-db|analytics-db/,
		}))
			expect((box as HTMLInputElement).checked).toBe(true);
		await user.click(screen.getByRole("button", { name: "Next" }));
		expect(await screen.findByText("Check and confirm")).toBeTruthy();
		expect(
			screen.getByText(/notes-db \(with a database dump\), analytics-db/),
		).toBeTruthy();
		await user.click(screen.getByRole("button", { name: "Add the server" }));
		await waitFor(() =>
			expect(api.backups.servers.add.mutate).toHaveBeenCalledTimes(1),
		);
		const sent = api.backups.servers.add.mutate.mock.calls[0]?.[0];
		expect(sent.containers).toEqual([
			{
				container: "notes-db",
				volumes: [{ name: "notes_pg", enabled: true }],
				bindMounts: [{ source: "/srv/notes", enabled: true }],
				stopDuringBackup: false,
				commands: {},
				dumps: [{ service: "notes-db", engine: "postgres", enabled: true }],
			},
			{
				container: "w6d3k9y2t5r8b1n4c7m0zxhq",
				volumes: [],
				bindMounts: [],
				stopDuringBackup: false,
				commands: {},
				dumps: [],
			},
		]);
		expect(sent.projects).toHaveLength(1);
	});

	it("a container alone is enough to go on; ticking and unticking it changes what is sent", async () => {
		const user = userEvent.setup();
		api.backups.servers.projects.query.mockResolvedValue([]);
		await toWhatStep(user);
		const next = screen.getByRole("button", { name: "Next" });
		expect(next.getAttribute("aria-disabled")).toBe("true");
		const box = await screen.findByRole("checkbox", { name: /notes-db/ });
		await user.click(box);
		await waitFor(() =>
			expect(
				screen
					.getByRole("button", { name: "Next" })
					.getAttribute("aria-disabled"),
			).not.toBe("true"),
		);
		await user.click(box);
		await waitFor(() =>
			expect(
				screen
					.getByRole("button", { name: "Next" })
					.getAttribute("aria-disabled"),
			).toBe("true"),
		);
	});

	it("a server that cannot list its containers says so, and projects can still be picked", async () => {
		const user = userEvent.setup();
		api.backups.servers.test.mutate
			.mockResolvedValueOnce(seen())
			.mockResolvedValueOnce(connected());
		api.backups.servers.containers.query.mockRejectedValue(
			new Error("docker did not answer"),
		);
		wrap(<AddServerSheet open onOpenChange={vi.fn()} />);
		await user.type(await screen.findByLabelText("Name in neod"), "home");
		await user.type(screen.getByLabelText("Address"), "backup.example.org");
		await user.type(screen.getByLabelText("User"), "backup");
		await user.click(
			screen.getByRole("button", { name: "Test the connection" }),
		);
		await user.click(
			await screen.findByRole("button", { name: "Trust this key and test" }),
		);
		await screen.findByText("Connected as backup");
		await user.click(screen.getByRole("button", { name: "Next" }));
		expect(
			await screen.findByText("Could not look for other containers"),
		).toBeTruthy();
		expect(await screen.findByTestId("bk-remote-projects")).toBeTruthy();
		// the button counts what was found
		expect(
			screen.getByRole("button", { name: "Back up everything found (1)" }),
		).toBeTruthy();
	});
});

describe("containers among what is not backed up, in the details of a server", () => {
	const scanned = () => ({
		...SAVED,
		scan: {
			at: Date.now() - 3_600_000,
			error: null,
			new: [
				{
					kind: "project" as const,
					name: "coolify",
					title: "Coolify itself",
					subtitle: null,
				},
				{
					kind: "container" as const,
					name: "plex",
					title: "plex",
					subtitle: "lscr.io/linuxserver/plex:latest",
				},
			],
			ignored: [
				{
					kind: "container" as const,
					name: "old-box",
					title: "old-box",
					subtitle: null,
				},
			],
		},
	});
	const open = () => wrap(<ServerPage serverId="srv-0123456789ab" />);
	beforeEach(() => {
		api.backups.items.list.query.mockResolvedValue([]);
		api.backups.servers.get.query.mockResolvedValue(scanned());
	});

	it("a container is told from a project, with its image", async () => {
		open();
		const rows = (await screen.findByTestId("bk-found-new")).querySelectorAll(
			"[data-testid=bk-found]",
		);
		expect(rows).toHaveLength(2);
		expect(rows[0]?.querySelector("[data-testid=bk-found-kind]")).toBeNull();
		expect(
			rows[1]?.querySelector("[data-testid=bk-found-kind]")?.textContent,
		).toBe(
			"Container started without Compose · lscr.io/linuxserver/plex:latest",
		);
		expect(screen.getByText(/compose projects and containers/)).toBeTruthy();
	});

	it("Back up and Ignore send the container's kind; Undo too", async () => {
		const user = userEvent.setup();
		api.backups.servers.backUpFound.mutate.mockResolvedValue({
			server: SAVED,
			started: [],
		});
		api.backups.servers.ignore.mutate.mockResolvedValue(SAVED);
		open();
		await user.click(
			await screen.findByRole("button", { name: "Back up plex" }),
		);
		await waitFor(() =>
			expect(api.backups.servers.backUpFound.mutate).toHaveBeenCalledWith({
				id: "srv-0123456789ab",
				names: [{ kind: "container", name: "plex" }],
				backupNow: true,
			}),
		);
		await user.click(screen.getByRole("button", { name: "Ignore plex" }));
		await waitFor(() =>
			expect(api.backups.servers.ignore.mutate).toHaveBeenCalledWith({
				id: "srv-0123456789ab",
				entry: { kind: "container", name: "plex" },
				ignore: true,
			}),
		);
		await user.click(
			await screen.findByRole("button", { name: "Stop ignoring old-box" }),
		);
		await waitFor(() =>
			expect(api.backups.servers.ignore.mutate).toHaveBeenLastCalledWith({
				id: "srv-0123456789ab",
				entry: { kind: "container", name: "old-box" },
				ignore: false,
			}),
		);
		expect(
			screen.getByRole("button", { name: "Back up everything found (2)" }),
		).toBeTruthy();
	});
});

describe("restoring an item that is a container", () => {
	const container = item({
		id: "srv-0123456789ab-c1",
		kind: "server-container",
		name: "example-server › notes-db",
		group: "server:srv-0123456789ab",
	});
	const config: ItemConfig = {
		kind: "server-container",
		container: "notes-db" as never,
		volumes: [
			{ name: "notes_pg" as never, enabled: true },
			{ name: "off_vol" as never, enabled: false },
		],
		bindMounts: [{ source: "/srv/notes" as never, enabled: true }],
		stopDuringBackup: true,
		commands: {},
	};

	it("is a server item: the container is stopped around an in-place restore and says so", () => {
		const what = { kind: "whole" } as const;
		expect(inPlaceText(container, what)).toContain(
			"The container is stopped first and started again after (also when the copy fails)",
		);
		expect(inPlaceText(container, what)).not.toContain("project");
		expect(copyText(container, what)).toContain(
			"The container is not stopped.",
		);
		expect(whatWords(container, what)).toBe("The whole container");
	});

	it("offers the whole container and its switched-on volumes, and no project folder", () => {
		const options = whatOptions(container, config);
		expect(options.map((o) => o.title)).toEqual([
			"The whole container",
			"Volume notes_pg",
			...options.slice(2).map((o) => o.title),
		]);
		expect(options[0]?.desc).toBe("1 volume, 1 bind mount");
		expect(options.some((o) => o.what.kind === "project-dir")).toBe(false);
	});

	it("a bind mount in a system folder can only be restored as a copy", () => {
		expect(
			inPlaceBlocker(container, {
				...config,
				bindMounts: [{ source: "/etc" as never, enabled: true }],
			} as ItemConfig),
		).toContain("/etc");
		expect(inPlaceBlocker(container, config)).toBeNull();
	});
});

describe("the page of a server", () => {
	const ITEMS = [
		item({
			id: "srv-0123456789ab-folders",
			kind: "server-folders",
			name: "example-server › Folders",
			group: "server:srv-0123456789ab",
			state: "protected",
			repoBytes: 2_000_000_000,
			newest: { at: Date.now() - 3_600_000, bytes: 5, addedBytes: 1 },
		}),
		item({
			id: "srv-0123456789ab-pabcdef01",
			kind: "server-project",
			name: "example-server › authentik",
			group: "server:srv-0123456789ab",
			state: "failed",
			repoBytes: 3_000_000_000,
			newest: { at: Date.now() - 7_200_000, bytes: 5, addedBytes: 1 },
		}),
		item({
			id: "s1",
			name: "immich",
			group: "stacks",
			repoBytes: 9_000_000_000,
		}),
	];
	beforeEach(() => {
		api.backups.servers.get.query.mockResolvedValue(SAVED);
		api.backups.servers.list.query.mockResolvedValue({
			servers: [SAVED],
			localRsync: true,
			keyAvailable: true,
		});
		api.backups.items.list.query.mockResolvedValue(ITEMS);
	});

	it("shows the facts of the server: Docker, the number of items, the space its items use and the newest backup", async () => {
		wrap(<ServerPage serverId="srv-0123456789ab" />);
		const space = await screen.findByTestId("bk-server-space");
		await waitFor(() => expect(space.textContent).toBe("5 GB"));
		expect(space.getAttribute("title")).toMatch(
			/shared with other items is counted for each/,
		);
		expect(screen.getByText("On")).toBeTruthy();
		expect(screen.getByText("Last backup")).toBeTruthy();
		expect(screen.getByText("1 hour ago")).toBeTruthy();
	});

	it("shows a dash while no item of the server is measured, never 0", async () => {
		api.backups.items.list.query.mockResolvedValue(
			ITEMS.map((i) => ({ ...i, repoBytes: null })),
		);
		wrap(<ServerPage serverId="srv-0123456789ab" />);
		const space = await screen.findByTestId("bk-server-space");
		await waitFor(() => expect(space.textContent).toBe("—"));
	});

	it("lists its items, not the items of other groups, with their state, last backup and size", async () => {
		wrap(<ServerPage serverId="srv-0123456789ab" />);
		expect(await screen.findByText("Folders")).toBeTruthy();
		expect(screen.getByText("authentik")).toBeTruthy();
		expect(screen.queryByText("immich")).toBeNull();
		expect(screen.getByText("Protected")).toBeTruthy();
		expect(screen.getByText("Failed")).toBeTruthy();
		expect(
			screen.getByText(/Last backup 1 hour ago · Space used 2 GB/),
		).toBeTruthy();
	});

	it("shows the disks of the server with how much is free, and when they were read", async () => {
		api.backups.servers.stats.query.mockResolvedValue({
			at: Date.now() - 30_000,
			error: null,
			disks: [
				{
					mount: "/",
					totalBytes: 500_000_000_000,
					usedBytes: 180_000_000_000,
					freeBytes: 320_000_000_000,
				},
				{
					mount: "/mnt/data",
					totalBytes: 4_000_000_000_000,
					usedBytes: 3_800_000_000_000,
					freeBytes: 200_000_000_000,
				},
			],
		});
		wrap(<ServerPage serverId="srv-0123456789ab" />);
		expect(await screen.findByText("320 GB free of 500 GB")).toBeTruthy();
		expect(screen.getByText("200 GB free of 4 TB")).toBeTruthy();
		expect(api.backups.servers.stats.query).toHaveBeenCalledWith({
			id: "srv-0123456789ab",
		});
	});

	it("says why the disks could not be read and keeps the last ones; the rest of the page still works", async () => {
		api.backups.servers.stats.query.mockResolvedValue({
			at: Date.now(),
			error: "df is missing",
			disks: [
				{
					mount: "/",
					totalBytes: 10_000_000_000,
					usedBytes: 4_000_000_000,
					freeBytes: 6_000_000_000,
				},
			],
		});
		wrap(<ServerPage serverId="srv-0123456789ab" />);
		expect(await screen.findByText("Could not read the disks")).toBeTruthy();
		expect(screen.getByText("df is missing")).toBeTruthy();
		expect(screen.getByText("6 GB free of 10 GB")).toBeTruthy();
		expect(
			screen.getByRole("button", { name: "Test the connection" }),
		).toBeTruthy();
	});

	it("does not wait for the disks: the page is there while they load", async () => {
		api.backups.servers.stats.query.mockReturnValue(new Promise(() => {}));
		wrap(<ServerPage serverId="srv-0123456789ab" />);
		expect(await screen.findByText("Folders")).toBeTruthy();
	});

	it("'Add backup targets' holds the scan: Scan now, and Back up everything found", async () => {
		api.backups.servers.get.query.mockResolvedValue({
			...SAVED,
			scan: {
				at: Date.now(),
				error: null,
				new: [{ kind: "project", name: "blog", title: "blog", subtitle: null }],
				ignored: [],
			},
		});
		wrap(<ServerPage serverId="srv-0123456789ab" />);
		expect(await screen.findByText("Add backup targets")).toBeTruthy();
		expect(
			await screen.findByRole("button", {
				name: "Back up everything found (1)",
			}),
		).toBeTruthy();
		expect(screen.getByRole("button", { name: "Scan now" })).toBeTruthy();
	});

	it("a server that does not exist says so, with a way back", async () => {
		api.backups.servers.get.query.mockRejectedValue(
			new TRPCClientError("No such server", {
				result: {
					error: {
						message: "No such server",
						code: -32004,
						data: { neoCode: "NOT_FOUND" },
					},
				},
			} as never),
		);
		wrap(<ServerPage serverId="srv-0123456789ab" />);
		expect(await screen.findByText("No such server")).toBeTruthy();
		expect(screen.getByRole("button", { name: "Overview" })).toBeTruthy();
	});
});

describe("Settings › Other servers", () => {
	it("Details… goes to the server's page", async () => {
		const user = userEvent.setup();
		const go = vi.fn();
		api.backups.servers.list.query.mockResolvedValue({
			servers: [SAVED],
			localRsync: true,
			keyAvailable: true,
		});
		wrap(
			<GoOverrideContext.Provider value={go}>
				<ServersCard />
			</GoOverrideContext.Provider>,
		);
		await user.click(
			await screen.findByRole("button", { name: "Details of example-server" }),
		);
		expect(go).toHaveBeenCalledWith("/backups/server/srv-0123456789ab");
	});
});
