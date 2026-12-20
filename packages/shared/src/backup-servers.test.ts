import { describe, expect, test } from "vitest";
import { ItemConfig } from "./backup-items.js";
import {
	COOLIFY_DEPLOY_DIR,
	ComposeProjectName,
	CoolifyInfo,
	containerConfigOf,
	containerItemLabel,
	containerTitle,
	coolifyFolderCandidates,
	projectConfigOf,
	projectItemLabel,
	projectTitle,
	RemoteBackupPath,
	RemoteCommand,
	RemoteContainerName,
	RemoteImage,
	RemoteLabel,
	RemotePath,
	ServerAddInput,
	ServerAddress,
	ServerBackUpFoundInput,
	ServerContainerConfig,
	ServerFoldersConfig,
	ServerIgnoreInput,
	ServerItemsInput,
	ServerPort,
	ServerProjectConfig,
	ServerRef,
	SshUser,
	serverInPlaceProblem,
} from "./backup-servers.js";

const accepts =
	(schema: { safeParse(v: unknown): { success: boolean } }) => (v: unknown) =>
		schema.safeParse(v).success;

describe("ServerAddress", () => {
	const ok = accepts(ServerAddress);
	test.each([
		"example.org",
		"backup.example.org",
		"host-1",
		"192.0.2.10",
		"2001:db8::1",
		"[2001:db8::1]".slice(1, -1),
		"a",
	])("accepts %j", (v) => expect(ok(v)).toBe(true));

	test.each([
		"",
		"user@example.org",
		"example org",
		"exa mple",
		"-oProxyCommand=x",
		"-example.org",
		"example.org\n",
		"example.org;ls",
		"ex$(ls).org",
		"example.org:22",
		"http://example.org",
		"a".repeat(254),
		"[::1]",
		"host name",
		"ex'ample",
		"exa|mple",
		"fe80::1%eth0",
		"example..org",
		".example.org",
	])("refuses %j", (v) => expect(ok(v)).toBe(false));

	test("is lower-cased", () => {
		expect(ServerAddress.parse("Example.ORG")).toBe("example.org");
	});
});

describe("SshUser", () => {
	const ok = accepts(SshUser);
	test.each(["backup", "_svc", "a", "root", "neo-backup_1", "a".repeat(32)])(
		"accepts %j",
		(v) => expect(ok(v)).toBe(true),
	);
	test.each([
		"",
		"Root",
		"1abc",
		"-abc",
		"a b",
		"a@b",
		"a;b",
		"a".repeat(33),
		"user\n",
		"a.b",
	])("refuses %j", (v) => expect(ok(v)).toBe(false));
});

describe("ServerPort", () => {
	test.each([1, 22, 2222, 65535])("accepts %j", (v) =>
		expect(accepts(ServerPort)(v)).toBe(true),
	);
	test.each([0, -1, 65536, 22.5, "22", null])("refuses %j", (v) =>
		expect(accepts(ServerPort)(v)).toBe(false),
	);
});

describe("RemotePath", () => {
	const ok = accepts(RemotePath);
	test.each([
		"/",
		"/home/backup",
		"/data/with space",
		"/data/with'quote",
		"/data/$HOME",
		"/data/ünï",
	])("accepts %j", (v) => expect(ok(v)).toBe(true));
	test.each([
		"",
		"relative",
		"./x",
		"/a/../b",
		"/a/./b",
		"/a//b",
		"/a/b/",
		"/a\nb",
		"/a\0b",
		"/a\tb",
		`/${"a".repeat(1100)}`,
		"~/x",
	])("refuses %j", (v) => expect(ok(v)).toBe(false));
});

describe("RemoteBackupPath", () => {
	const ok = accepts(RemoteBackupPath);
	test.each(["/home/backup", "/data/with space", "/etc"])("accepts %j", (v) =>
		expect(ok(v)).toBe(true),
	);
	test.each([
		"/",
		"/proc",
		"/proc/1",
		"/sys",
		"/dev/shm",
		"/run",
		"/data/*",
		"/data/a?b",
		"/data/[ab]",
		"/data/a\nb",
	])("refuses %j", (v) => expect(ok(v)).toBe(false));
});

describe("RemoteCommand", () => {
	const ok = accepts(RemoteCommand);
	test.each([
		"docker exec app php artisan down",
		"echo 'a b' && ls",
		"x".repeat(1000),
	])("accepts %j", (v) => expect(ok(v)).toBe(true));
	test.each(["", "   ", "a\nb", "a\rb", "a\0b", "x".repeat(1001)])(
		"refuses %j",
		(v) => expect(ok(v)).toBe(false),
	);
});

describe("ComposeProjectName", () => {
	test.each(["authentik", "my_app-2"])("accepts %j", (v) =>
		expect(accepts(ComposeProjectName)(v)).toBe(true),
	);
	test.each(["", "-x", "A", "a b", "a;b", "a/b", "a".repeat(65)])(
		"refuses %j",
		(v) => expect(accepts(ComposeProjectName)(v)).toBe(false),
	);
});

describe("configs", () => {
	test("a folders config needs at least one folder, no duplicates are required", () => {
		expect(
			ServerFoldersConfig.safeParse({ paths: ["/data"], excludes: [] }).success,
		).toBe(true);
		expect(
			ServerFoldersConfig.safeParse({ paths: [], excludes: [] }).success,
		).toBe(false);
		expect(
			ServerFoldersConfig.safeParse({
				paths: ["/data"],
				excludes: [],
				extra: 1,
			}).success,
		).toBe(false);
	});

	const project = {
		project: "authentik",
		volumes: [{ name: "db_data", enabled: true }],
		bindMounts: [{ source: "/srv/media", enabled: false }],
		projectDir: { path: "/opt/authentik", enabled: true },
		stopDuringBackup: false,
		commands: {},
		dumps: [],
	};
	test("a project config", () => {
		expect(ServerProjectConfig.safeParse(project).success).toBe(true);
		expect(
			ServerProjectConfig.safeParse({
				...project,
				commands: { before: "echo hi\nrm -rf /" },
			}).success,
		).toBe(false);
		expect(
			ServerProjectConfig.safeParse({ ...project, project: "A B" }).success,
		).toBe(false);
	});

	test("the item configuration of both kinds", () => {
		expect(
			ItemConfig.safeParse({
				kind: "server-folders",
				paths: ["/data"],
				excludes: ["*.tmp"],
			}).success,
		).toBe(true);
		expect(
			ItemConfig.safeParse({ kind: "server-project", ...project }).success,
		).toBe(true);
		expect(
			ItemConfig.safeParse({
				kind: "server-folders",
				paths: ["relative"],
				excludes: [],
			}).success,
		).toBe(false);
	});
});

describe("inputs", () => {
	test("a server ref is an id or an address with a fingerprint", () => {
		expect(ServerRef.safeParse({ id: "srv-0123456789ab" }).success).toBe(true);
		expect(
			ServerRef.safeParse({ address: "example.org", port: 22, user: "backup" })
				.success,
		).toBe(true);
		expect(
			ServerRef.safeParse({ address: "user@example.org", port: 22, user: "b" })
				.success,
		).toBe(false);
		expect(ServerRef.safeParse({}).success).toBe(false);
	});

	test("add needs the fingerprint the owner trusted", () => {
		const base = {
			name: "example-server",
			address: "example.org",
			port: 22,
			user: "backup",
		};
		expect(ServerAddInput.safeParse(base).success).toBe(false);
		expect(
			ServerAddInput.safeParse({
				...base,
				trustedFingerprint: `SHA256:${"a".repeat(43)}`,
			}).success,
		).toBe(true);
		expect(
			ServerAddInput.safeParse({ ...base, trustedFingerprint: "SHA256:short" })
				.success,
		).toBe(false);
	});

	test("a request can add as many projects and containers as a scan lists, and no more", () => {
		const base = {
			name: "example-server",
			address: "example.org",
			port: 22,
			user: "backup",
			trustedFingerprint: `SHA256:${"a".repeat(43)}`,
		};
		const project = (i: number) => ({
			project: `app${i}`,
			volumes: [],
			bindMounts: [],
			projectDir: null,
			stopDuringBackup: false,
			commands: {},
		});
		const container = (i: number) => ({
			container: `box${i}`,
			volumes: [],
			bindMounts: [],
			stopDuringBackup: false,
			commands: {},
		});
		const many = (make: (i: number) => unknown, n: number) =>
			Array.from({ length: n }, (_v, i) => make(i));
		expect(
			ServerAddInput.safeParse({
				...base,
				projects: many(project, 200),
				containers: many(container, 200),
			}).success,
		).toBe(true);
		expect(
			ServerAddInput.safeParse({ ...base, projects: many(project, 201) })
				.success,
		).toBe(false);
		expect(
			ServerItemsInput.safeParse({
				id: "srv-0123456789ab",
				containers: many(container, 201),
			}).success,
		).toBe(false);
		expect(
			ServerItemsInput.safeParse({
				id: "srv-0123456789ab",
				containers: many(container, 200),
			}).success,
		).toBe(true);
	});
});

describe("serverInPlaceProblem", () => {
	test("system folders and their trees can only be restored as a copy", () => {
		for (const path of [
			"/etc",
			"/var",
			"/var/lib",
			"/home",
			"/root",
			"/usr",
			"/usr/local/bin",
			"/boot/efi",
			"/lib64",
		])
			expect(serverInPlaceProblem(path), path).not.toBeNull();
	});
	test("what is inside them, and application folders, can be restored in place", () => {
		for (const path of [
			"/etc/caddy",
			"/var/lib/app",
			"/home/backup/data",
			"/srv/media",
			"/opt/app",
			"/data/coolify",
		])
			expect(serverInPlaceProblem(path), path).toBeNull();
	});
});

describe("RemoteImage", () => {
	test.each([
		"postgres",
		"postgres:16-alpine",
		"lscr.io/linuxserver/plex:latest",
		"ghcr.io/example/app:1.2_x+build",
		"nginx@sha256:0123abcd",
		"x".repeat(300),
	])("accepts %s", (v) => expect(accepts(RemoteImage)(v)).toBe(true));
	test.each([
		"",
		"x".repeat(301),
		"a b",
		" a",
		"a\nb",
		"a\u0000b",
		"a‮b",
		"a b",
		"a​b",
		"a;b",
		"$(id)",
		"a`b`",
		"é",
	])("refuses %j", (v) => expect(accepts(RemoteImage)(v)).toBe(false));
});

describe("RemoteLabel and Coolify's names", () => {
	test.each(["blog", "my app", "home / production", "x".repeat(100), "$(id)"])(
		"accepts %s",
		(v) => expect(accepts(RemoteLabel)(v)).toBe(true),
	);
	test.each([
		"",
		"x".repeat(101),
		" blog",
		"blog ",
		"a\nb",
		"a\u0000b",
		"a\u001bb",
		"a‮b",
		"a b",
		"a​b",
		"a › b",
	])("refuses %j", (v) => expect(accepts(RemoteLabel)(v)).toBe(false));

	test("a Coolify project needs all three names", () => {
		expect(
			CoolifyInfo.safeParse({ resource: "a", project: "b", environment: "c" })
				.success,
		).toBe(true);
		expect(CoolifyInfo.safeParse({ resource: "a", project: "b" }).success).toBe(
			false,
		);
	});
});

describe("containers and scanned things", () => {
	test("a container name is Docker's rule", () => {
		const ok = accepts(RemoteContainerName);
		expect(ok("coolify-db")).toBe(true);
		expect(ok("a.b_c-1")).toBe(true);
		for (const bad of ["", "-a", ".a", "a b", "a;b", "a/b", "a".repeat(129)])
			expect(ok(bad), bad).toBe(false);
	});

	test("what the owner may ignore or back up by name is checked", () => {
		const ok = accepts(ServerIgnoreInput);
		const id = "srv-0123456789ab";
		expect(
			ok({ id, entry: { kind: "project", name: "app" }, ignore: true }),
		).toBe(true);
		expect(
			ok({ id, entry: { kind: "volume", name: "app" }, ignore: true }),
		).toBe(false);
		expect(
			ok({ id, entry: { kind: "project", name: "a b" }, ignore: true }),
		).toBe(false);
		expect(
			accepts(ServerBackUpFoundInput)({
				id,
				names: [{ kind: "container", name: "web" }],
			}),
		).toBe(true);
		expect(ServerBackUpFoundInput.parse({ id }).backupNow).toBe(false);
	});
});

describe("how a scanned project is shown", () => {
	const plain = { project: "app", coolify: null, coolifyItself: false };
	test("a project is its own title", () => {
		expect(projectTitle(plain)).toEqual({
			title: "app",
			subtitle: null,
			id: "app",
		});
		expect(projectItemLabel(plain)).toBe("app");
	});
	test("a Coolify project is its resource, with Coolify's project and environment under it", () => {
		const view = {
			project: "qwk0g8",
			coolify: { resource: "blog", project: "home", environment: "production" },
			coolifyItself: false,
		};
		expect(projectTitle(view)).toEqual({
			title: "blog",
			subtitle: "Coolify · home / production",
			id: "qwk0g8",
		});
		expect(projectItemLabel(view)).toBe("blog");
	});
	test("Coolify's own project is Coolify itself", () => {
		expect(
			projectTitle({ project: "coolify", coolify: null, coolifyItself: true }),
		).toEqual({ title: "Coolify itself", subtitle: null, id: "coolify" });
	});
});

describe("projectConfigOf: everything ticked, nothing stopped", () => {
	const view = {
		project: "app",
		workingDir: "/opt/app",
		services: [],
		volumes: [{ name: "app_db", mountpoint: "/v/app_db" }],
		bindMounts: [
			{ source: "/srv/media", service: "web" },
			{ source: "/var/run/docker.sock", service: "web" },
			{ source: "/", service: null },
		],
		databases: [{ service: "db", engine: "postgres" as const }],
		coolify: null,
		coolifyItself: false,
	};
	test("volumes, binds, the project folder and the databases found; no socket and no root", () => {
		const config = projectConfigOf(view);
		expect(ServerProjectConfig.safeParse(config).success).toBe(true);
		expect(config).toEqual({
			project: "app",
			volumes: [{ name: "app_db", enabled: true }],
			bindMounts: [{ source: "/srv/media", enabled: true }],
			projectDir: { path: "/opt/app", enabled: true },
			stopDuringBackup: false,
			commands: {},
			dumps: [{ service: "db", engine: "postgres", enabled: true }],
		});
	});
	test("no project folder when the server did not say or it is not one to back up", () => {
		expect(
			projectConfigOf({ ...view, workingDir: null }).projectDir,
		).toBeNull();
		expect(
			projectConfigOf({ ...view, workingDir: "/proc/x" }).projectDir,
		).toBeNull();
	});
	test("a Coolify app's deployment folder is no project folder (Coolify removes it after the deploy)", () => {
		const coolify = { resource: "myapp", project: "p", environment: "e" };
		const deploy = "/artifacts/k3p9w2xq5v7b1n8c4m6d0zrt";
		const config = projectConfigOf({ ...view, coolify, workingDir: deploy });
		expect(config.projectDir).toBeNull();
		expect(ServerProjectConfig.safeParse(config).success).toBe(true);
		// volumes and binds are still backed up
		expect(config.volumes).toHaveLength(1);
		expect(config.bindMounts).toHaveLength(1);
		// the app's own folder (what the scan resolves it to) is kept
		const own = "/data/coolify/applications/g5b2n8zq1x4m7v3c9j6k0rfh";
		expect(
			projectConfigOf({ ...view, coolify, workingDir: own }).projectDir,
		).toEqual({ path: own, enabled: true });
		// any other project's folder at /artifacts is the owner's business
		expect(projectConfigOf({ ...view, workingDir: deploy }).projectDir).toEqual(
			{ path: deploy, enabled: true },
		);
	});
});

describe("where a Coolify app's own folder is", () => {
	test("the deployment folder is one level below /artifacts", () => {
		expect(COOLIFY_DEPLOY_DIR.test("/artifacts/k3p9w2xq5v7b1n8c4m6d0zrt")).toBe(
			true,
		);
		for (const other of [
			"/artifacts",
			"/artifacts/",
			"/artifacts/a/b",
			"/artifacts/a b",
			"/x/artifacts/a",
			"/artifacts/..",
		])
			expect(COOLIFY_DEPLOY_DIR.test(other)).toBe(false);
	});
	test("a Coolify uuid has two places to look, anything else none", () => {
		expect(coolifyFolderCandidates("g5b2n8zq1x4m7v3c9j6k0rfh")).toEqual([
			"/data/coolify/applications/g5b2n8zq1x4m7v3c9j6k0rfh",
			"/data/coolify/services/g5b2n8zq1x4m7v3c9j6k0rfh",
		]);
		for (const name of [
			"authentik",
			"short",
			"has-dash-aaaaaaaaaaaaaaaa",
			"UPPERCASEAAAAAAAAAAAAAAA",
			"a".repeat(41),
			"../../etcaaaaaaaaaaaaaaaa",
		])
			expect(coolifyFolderCandidates(name)).toEqual([]);
	});
});

describe("a container Compose did not start", () => {
	const plain = {
		name: "plex",
		image: "linuxserver/plex:latest",
		coolify: null,
	};
	test("a container is its own title with its image under it", () => {
		expect(containerTitle(plain)).toEqual({
			title: "plex",
			subtitle: "linuxserver/plex:latest",
			id: "plex",
		});
		expect(containerItemLabel(plain)).toBe("plex");
		expect(containerTitle({ ...plain, image: null }).subtitle).toBeNull();
	});
	test("a Coolify container is its resource, with Coolify's project and environment under it", () => {
		const view = {
			name: "x4g8ck",
			image: "postgres:16",
			coolify: { resource: "analytics", project: "home", environment: "prod" },
		};
		expect(containerTitle(view)).toEqual({
			title: "analytics",
			subtitle: "Coolify · home / prod",
			id: "x4g8ck",
		});
		expect(containerItemLabel(view)).toBe("analytics");
	});

	const view = {
		name: "notes-db",
		image: "postgres:16",
		running: true,
		volumes: [{ name: "notes_pg", mountpoint: "/v/notes_pg" }],
		bindMounts: [
			{ source: "/srv/notes" },
			{ source: "/var/run/docker.sock" },
			{ source: "/" },
		],
		databases: [{ service: "notes-db", engine: "postgres" as const }],
		coolify: null,
	};
	test("everything ticked, no socket, no root, nothing stopped; it is a config the item accepts", () => {
		const config = containerConfigOf(view);
		expect(ServerContainerConfig.safeParse(config).success).toBe(true);
		expect(config).toEqual({
			container: "notes-db",
			volumes: [{ name: "notes_pg", enabled: true }],
			bindMounts: [{ source: "/srv/notes", enabled: true }],
			stopDuringBackup: false,
			commands: {},
			dumps: [{ service: "notes-db", engine: "postgres", enabled: true }],
		});
		expect(
			ItemConfig.safeParse({ kind: "server-container", ...config }).success,
		).toBe(true);
	});
	test("a project's keys or an invalid name are refused", () => {
		const config = containerConfigOf(view);
		const ok = accepts(ServerContainerConfig);
		expect(ok({ ...config, project: "app" })).toBe(false);
		expect(ok({ ...config, projectDir: null })).toBe(false);
		for (const bad of ["", "-a", "a b", "a;b", "$(id)", "a".repeat(129)])
			expect(ok({ ...config, container: bad }), bad).toBe(false);
		expect(ok({ ...config, commands: { before: "echo hi\nrm -rf /" } })).toBe(
			false,
		);
	});
	test("the add and items inputs take containers (none by default)", () => {
		expect(
			ServerItemsInput.parse({ id: "srv-0123456789ab" }).containers,
		).toEqual([]);
		expect(
			accepts(ServerItemsInput)({
				id: "srv-0123456789ab",
				containers: [containerConfigOf(view)],
			}),
		).toBe(true);
	});
});
