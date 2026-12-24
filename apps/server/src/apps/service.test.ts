import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { MockDocker } from "@neo/host";
import { NeoError, splitRiskKey } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
	type ImageHarness,
	imageHarness,
} from "../docker/image-projects/test-support.js";
import { ProxyIpam } from "../stacks/ipam.js";
import { opId } from "../stacks/test-support.js";
import { devCompose, prodCompose } from "./compose.js";
import { previewAddressOf } from "./network.js";
import {
	type AppDeps,
	type AppService,
	acknowledgementFor,
	createAppService,
	devStackFlags,
	prodStackFlags,
} from "./service.js";
import { TEMPLATE_IDS, TEMPLATE_RULES } from "./templates.js";

let h: ImageHarness;
let apps: AppService;
let audits: { actor: string; action: string; target: string }[];
let internals: Record<string, unknown>[];
let appsRoot: string | null;

const docker = () => h.host.docker as MockDocker;
const folder = (name: string) => join(h.dirs.projects, ".images", name);

function make(extra: Partial<AppDeps> = {}) {
	return createAppService({
		images: h.images,
		files: h.files,
		stacks: h.service,
		publishing: {
			addInternal: async (input) => {
				internals.push({ ...input });
				return {} as never;
			},
		},
		jobs: h.jobs,
		docker: h.host.docker,
		ipam: new ProxyIpam(h.db, "172.30.0.0/16"),
		clock: () => h.now.value,
		appsRoot: () => appsRoot,
		owner: { uid: 1000, gid: 1000 },
		addressOf: (label) => `https://${label}.lab.test`,
		audit: (entry) => audits.push(entry),
		pollMs: 5,
		healthWaitMs: 1000,
		...extra,
	});
}

beforeEach(() => {
	h = imageHarness();
	audits = [];
	internals = [];
	appsRoot = null;
	apps = make();
});
afterEach(async () => {
	vi.restoreAllMocks();
	await h.close();
});

/** The dev compose neo makes for the app now: the address on the app's own network is what Docker gave the network. */
async function expectedDev(name: string): Promise<string> {
	const net = (await h.host.docker.networks()).find(
		(n) => n.name === `neo-app-${name}`,
	);
	return devCompose(
		name,
		folder(name),
		1000,
		1000,
		previewAddressOf(net as NonNullable<typeof net>),
	);
}

const create = (name: string, template = "fullstack") =>
	apps.create({ name, template, actor: "assistant" });

describe("acknowledgementFor", () => {
	const key = (service: string, detail: string, code = "bind_outside_roots") =>
		`${code}|${service}|${detail}`;
	const allowed = devStackFlags("/srv/apps/a");

	test("acknowledges the bind of the app folder and neod's two labels, and nothing else", () => {
		expect(
			acknowledgementFor(
				[
					key("dev", "/srv/apps/a"),
					key("dev", "label:dev.neo.app", "unreviewed_option"),
					key("dev", "label:dev.neo.app.role", "unreviewed_option"),
				],
				allowed,
			).sort(),
		).toEqual(["bind_outside_roots", "unreviewed_option"]);
		expect(acknowledgementFor([], allowed)).toEqual([]);
		expect(
			acknowledgementFor(
				[key("app", "label:dev.neo.app", "unreviewed_option")],
				prodStackFlags(),
			),
		).toEqual(["unreviewed_option"]);
	});

	test("refuses another path, another service, another code or label, and a folder that only starts the same", () => {
		for (const bad of [
			key("dev", "/srv/apps/other"),
			key("dev", "/srv/apps/a/sub"),
			key("dev", "/srv/apps/a2"),
			key("init", "/srv/apps/a"),
			key("dev", "/srv/apps/a", "docker_socket"),
			key("dev", "/srv/apps/a", "privileged"),
			key("dev", "label:dev.neo.stack", "unreviewed_option"),
			key("dev", "label:dev.neo.app", "docker_socket"),
			key("web", "label:dev.neo.app", "unreviewed_option"),
			key("dev", "/var/run/docker.sock", "docker_socket"),
		])
			expect(() => acknowledgementFor([bad], allowed)).toThrow(NeoError);
		// one good key does not cover a bad one next to it
		expect(() =>
			acknowledgementFor(
				[key("dev", "/srv/apps/a"), key("dev", "/etc")],
				allowed,
			),
		).toThrow(/asks for more than its folder and neod's labels/);
		// the prod stack has no folder to bind
		expect(() =>
			acknowledgementFor([key("dev", "/srv/apps/a")], prodStackFlags()),
		).toThrow(NeoError);
	});
});

describe("create", () => {
	test.each([...TEMPLATE_IDS])(
		"%s: files copied, labels, the preview name behind the neod sign-in, a deployed dev stack",
		async (template) => {
			const result = await create("hello", template);
			expect(result).toEqual({
				preview: "https://hello-dev.lab.test",
				rules: TEMPLATE_RULES,
			});
			// the template's files are in the app folder, and it is an app
			expect(existsSync(join(folder("hello"), "package.json"))).toBe(true);
			expect(existsSync(join(folder("hello"), "README.md"))).toBe(true);
			expect(existsSync(join(folder("hello"), "node_modules"))).toBe(false);
			const row = h.images.store.byName("hello");
			expect(row).toMatchObject({
				appTemplate: template,
				folder: null,
				appState: "local",
				lastActivityAt: h.now.value,
			});
			// the dev stack: its compose is the generated one, its container carries the labels
			const dev = h.service.store.byName("hello-dev");
			expect(dev?.deployedRev).not.toBeNull();
			expect((await h.service.composeGet("hello-dev")).text).toBe(
				await expectedDev("hello"),
			);
			const containers = await docker().containers({ project: "hello-dev" });
			const devContainer = containers.find((c) => c.service === "dev");
			expect(devContainer?.labels).toMatchObject({
				"dev.neo.app": "hello",
				"dev.neo.app.role": "dev",
			});
			// the internal name: behind the neo sign-in, LAN and Tailscale (the internal listener only answers those)
			expect(internals).toEqual([
				{
					name: "hello-dev",
					label: "hello-dev",
					service: "dev",
					port: 5173,
					access: { kind: "any" },
					auth: "neo",
				},
			]);
			// the first snapshot says where the files came from
			expect(await apps.undo({ name: "hello" })).toEqual({
				snapshots: [{ id: 1, label: `created from ${template}` }],
			});
			expect(audits).toEqual([
				{ actor: "assistant", action: "app.create", target: "hello" },
			]);
		},
	);

	test("the dev container is on a network of its own, not on neo-proxy, and the route goes to its address there (A2-I7)", async () => {
		const ipam = new ProxyIpam(h.db, "172.30.0.0/16");
		const assign = vi.spyOn(ipam, "assignExternal");
		apps = make({ ipam });
		await create("hello");
		const net = (await h.host.docker.networks()).find(
			(n) => n.name === "neo-app-hello",
		);
		expect(net?.labels).toMatchObject({
			"dev.neo.managed": "1",
			"dev.neo.app.network": "hello",
		});
		const [dev] = (await docker().containers({ project: "hello-dev" })).filter(
			(c) => c.service === "dev",
		);
		expect(dev?.networks.map((n) => n.name)).toEqual(["neo-app-hello"]);
		// the address given to the route is the container's, outside the neo-proxy subnet
		const row = h.service.store.byName("hello-dev");
		expect(assign).toHaveBeenCalledWith(row?.id, "dev", dev?.networks[0]?.ip);
		expect(dev?.networks[0]?.ip?.startsWith("172.30.")).toBe(false);
	});

	test("a network that is not neod's under that name stops the app from being made, and nothing is left behind", async () => {
		await h.host.docker.createNetwork({
			name: "neo-app-hello",
			internal: false,
			labels: {},
		});
		await expect(create("hello")).rejects.toThrow(/did not make for this app/);
		expect(h.images.store.byName("hello")).toBeNull();
		// the stranger's network is not removed
		expect(
			(await h.host.docker.networks()).some((n) => n.name === "neo-app-hello"),
		).toBe(true);
	});

	test("an app folder that is on a share or a network file system is refused, nothing is made (A2-I5)", async () => {
		const refused = new NeoError(
			"INVALID",
			"The app folder must be on this machine's own disk, not on a NAS share or a network file system.",
		);
		const check = vi.fn().mockRejectedValue(refused);
		apps = make({ assertLocalFolder: check });
		await expect(create("hello")).rejects.toThrow(/own disk/);
		expect(check).toHaveBeenCalledWith(h.images.imagesRoot);
		expect(h.images.store.byName("hello")).toBeNull();
		expect(h.service.store.byName("hello-dev")).toBeNull();
		// the folder of the setting is the one asked about
		appsRoot = join(h.dirs.projects, "apps-root");
		mkdirSync(appsRoot, { recursive: true });
		await expect(create("other")).rejects.toThrow(/own disk/);
		expect(check).toHaveBeenLastCalledWith(appsRoot);
	});

	test("a rollback that cannot remove the project says so and keeps the name taken", async () => {
		vi.spyOn(h.images, "delete").mockRejectedValue(new Error("EROFS"));
		vi.spyOn(h.service, "validate").mockResolvedValue({
			ok: false,
			issues: [{ severity: "error", message: "broken" }],
		} as never);
		await expect(create("hello")).rejects.toThrow(
			/stays in the Docker app \(EROFS\)/,
		);
	});

	test("a name ending in -dev, or one whose dev stack is another app's name, is refused (A2-M4)", async () => {
		await expect(create("shop-dev")).rejects.toThrow(
			/collide with the dev stack/,
		);
		await create("shop2");
		await h.images.create("shop3-dev");
		await expect(create("shop3")).rejects.toThrow(
			/is an app or a project already/,
		);
		expect(h.images.store.byName("shop3")).toBeNull();
	});

	test("a rollback removes the network it made", async () => {
		vi.spyOn(h.service, "validate").mockRejectedValue(new Error("no"));
		await expect(create("hello")).rejects.toThrow();
		expect(
			(await h.host.docker.networks()).some((n) => n.name === "neo-app-hello"),
		).toBe(false);
	});

	test("the deploy acknowledges the bind of the app folder and nothing else", async () => {
		const deploy = vi.spyOn(h.service, "deploy");
		await create("hello");
		expect(deploy).toHaveBeenCalledTimes(1);
		const call = deploy.mock.calls[0]?.[0];
		expect(call?.name).toBe("hello-dev");
		expect([...(call?.acknowledge ?? [])].sort()).toEqual([
			"bind_outside_roots",
			"unreviewed_option",
		]);
		// what the compose check flagged was that one path and neo's two labels, and the ack covers exactly those
		const check = await h.service.validate({
			name: "hello-dev",
			text: await expectedDev("hello"),
		});
		expect(
			(check.riskKeys ?? []).map((key) => splitRiskKey(key).base).sort(),
		).toEqual([...devStackFlags(folder("hello"))].sort());
	});

	test("a dev stack that asks for more than the app folder is not acknowledged, and nothing is left behind", async () => {
		const validate = vi.spyOn(h.service, "validate");
		validate.mockResolvedValueOnce({
			ok: true,
			issues: [],
			services: [],
			variables: [],
			risks: ["bind_outside_roots", "privileged"],
			riskKeys: [
				`bind_outside_roots|dev|${folder("hello")}`,
				"privileged|dev|true",
			],
		});
		const deploy = vi.spyOn(h.service, "deploy");
		await expect(create("hello")).rejects.toThrow(
			/asks for more than its folder and neod's labels/,
		);
		expect(deploy).not.toHaveBeenCalled();
		expect(h.images.exists("hello")).toBe(false);
		expect(existsSync(folder("hello"))).toBe(false);
		expect(h.service.store.byName("hello-dev")).toBeNull();
	});

	test("refuses a name that exists, as an app, a project or a stack, and does not touch an edited dev stack", async () => {
		await create("hello");
		const before = await h.service.composeGet("hello-dev");
		const edited = `${before.text}# edited by the owner\n`;
		await h.service.composeSave({
			name: "hello-dev",
			text: edited,
			baseSha256: before.sha256,
		});
		await expect(create("hello")).rejects.toMatchObject({ code: "CONFLICT" });
		await expect(create("hello", "api")).rejects.toThrow(/already exists/);
		expect((await h.service.composeGet("hello-dev")).text).toBe(edited);
		// a plain image project
		await h.images.create("plain");
		await expect(create("plain")).rejects.toMatchObject({ code: "CONFLICT" });
		// a stack of that name, or of the dev name
		await h.service.create({
			opId: opId(),
			name: "taken",
			source: { kind: "inline" },
			compose:
				"services:\n  web:\n    image: busybox:1.36\n    command: sleep 3600\n",
			tags: [],
			description: "",
			env: [],
			internal: null,
			publicHostname: null,
			deploy: false,
		});
		await expect(create("taken")).rejects.toMatchObject({ code: "CONFLICT" });
		expect(h.images.exists("taken")).toBe(false);
	});

	test("refuses a bad name or an unknown template", async () => {
		await expect(create("Bad Name")).rejects.toMatchObject({ code: "INVALID" });
		await expect(create("x")).rejects.toMatchObject({ code: "INVALID" });
		await expect(create("a".repeat(37))).rejects.toMatchObject({
			code: "INVALID",
		});
		await expect(create("hello", "rails")).rejects.toThrow(/Unknown template/);
		expect(h.images.exists("hello")).toBe(false);
	});

	test("the app folder setting: a folder below it, stored on the project, and the bind is that folder", async () => {
		appsRoot = join(h.dirs.base, "apps-root");
		mkdirSync(appsRoot, { recursive: true });
		const deploy = vi.spyOn(h.service, "deploy");
		await create("hello");
		const where = join(appsRoot, "hello");
		expect(existsSync(join(where, "package.json"))).toBe(true);
		expect(h.images.store.byName("hello")?.folder).toBe(where);
		expect(existsSync(folder("hello"))).toBe(false);
		expect((await h.service.composeGet("hello-dev")).text).toContain(
			`"${where}:/app"`,
		);
		expect([...(deploy.mock.calls[0]?.[0].acknowledge ?? [])].sort()).toEqual([
			"bind_outside_roots",
			"unreviewed_option",
		]);
		// the image project service reads files from that folder
		expect(h.images.folderOf(h.images.store.byName("hello") as never)).toBe(
			where,
		);
	});

	test("a failing deploy of the dev stack leaves the app and says what to do", async () => {
		vi.spyOn(h.service, "deploy").mockRejectedValueOnce(
			new NeoError("INVALID", "boom"),
		);
		await expect(create("hello")).rejects.toThrow(
			/The app hello was created, but its dev stack did not start: boom/,
		);
		expect(h.images.exists("hello")).toBe(true);
		expect(h.service.store.byName("hello-dev")).not.toBeNull();
	});
});

describe("require, touch and the dev container", () => {
	test("a name that is not an app is refused with its own sentence", async () => {
		await h.images.create("plain");
		expect(() => apps.require("plain")).toThrow("plain is not an app.");
		expect(() => apps.require("nothing")).toThrow("nothing is not an app.");
		await expect(apps.undo({ name: "plain" })).rejects.toThrow(
			"plain is not an app.",
		);
		await expect(apps.release({ name: "plain", actor: "a" })).rejects.toThrow(
			"plain is not an app.",
		);
		apps.touch("plain");
		expect(h.images.store.byName("plain")?.lastActivityAt).toBeNull();
	});

	test("touch sets the activity of an app", async () => {
		await create("hello");
		h.now.value += 60_000;
		apps.touch("hello");
		expect(h.images.store.byName("hello")?.lastActivityAt).toBe(h.now.value);
	});

	test("devContainerOf and isDevContainer go by the labels, the stack and the mounts", async () => {
		await create("hello");
		const id = await apps.devContainerOf("hello");
		expect(id).not.toBeNull();
		expect(await apps.isDevContainer(id as string)).toEqual({ app: "hello" });
		expect(await apps.isDevContainer("hello-dev-dev-1")).toEqual({
			app: "hello",
		});
		expect(await apps.devContainerOf("nothing")).toBeNull();
		// a container of some other stack, and the init container, are not dev containers
		const init = (
			await docker().containers({ project: "hello-dev", all: true })
		).find((c) => c.service === "init");
		if (init) expect(await apps.isDevContainer(init.id)).toBeNull();
		expect(await apps.isDevContainer("")).toBeNull();
		expect(await apps.isDevContainer("0123456789ab")).toBeNull();
	});
});

describe("the proof that a container is the dev container neod made (A2-I1)", () => {
	type Record = NonNullable<
		Awaited<ReturnType<typeof h.host.docker.container>>
	>;
	let real: Record;
	let ref: string;
	beforeEach(async () => {
		await create("hello");
		real = (await docker().containers({ project: "hello-dev" })).find(
			(c) => c.service === "dev",
		) as Record;
		ref = real.id;
	});

	/** The container as `docker inspect` would say it after `change`, in the list and on its own. */
	const withChange = (change: (c: Record) => void) => {
		const copy = structuredClone(real);
		change(copy);
		vi.spyOn(h.host.docker, "containers").mockImplementation(async () => [
			copy,
		]);
		vi.spyOn(h.host.docker, "container").mockImplementation(async () => copy);
	};
	const security = (c: Record) => c.security as NonNullable<Record["security"]>;

	test("the container as neod made it passes", async () => {
		withChange(() => {});
		expect(await apps.isDevContainer(ref)).toEqual({ app: "hello" });
	});

	test.each<[string, (c: Record) => void]>([
		[
			"another stack",
			(c) => {
				c.project = "evil";
			},
		],
		[
			"another service",
			(c) => {
				c.service = "web";
			},
		],
		[
			"another role label",
			(c) => {
				c.labels = { ...c.labels, "dev.neo.app.role": "prod" };
			},
		],
		[
			"a bind of another host folder",
			(c) => {
				c.mounts = [
					...(c.mounts ?? []),
					{
						type: "bind",
						source: "/mnt/neo/share",
						target: "/data",
						rw: true,
						volume: null,
					},
				];
			},
		],
		[
			"the app folder at another place",
			(c) => {
				for (const m of c.mounts ?? []) if (m.type === "bind") m.target = "/x";
			},
		],
		[
			"a volume that is not one of the two",
			(c) => {
				c.mounts = [
					...(c.mounts ?? []),
					{
						type: "volume",
						source: "/var/lib/docker/volumes/other/_data",
						target: "/other",
						rw: true,
						volume: "other",
					},
				];
			},
		],
		[
			"no mounts known",
			(c) => {
				delete c.mounts;
			},
		],
		[
			"no privileges known",
			(c) => {
				delete c.security;
			},
		],
		[
			"privileged",
			(c) => {
				security(c).privileged = true;
			},
		],
		[
			"an added capability",
			(c) => {
				security(c).capAdd = ["SYS_ADMIN"];
			},
		],
		[
			"the host's network",
			(c) => {
				security(c).networkMode = "host";
			},
		],
		[
			"the default network (neo-proxy or any other)",
			(c) => {
				security(c).networkMode = "neo-proxy";
			},
		],
		[
			"neo-proxy joined as a second network (NetworkMode still the app's own)",
			(c) => {
				c.networks = [...c.networks, { name: "neo-proxy", ip: "172.20.0.9" }];
			},
		],
		[
			"another network than the app's own as the only one",
			(c) => {
				c.networks = [{ name: "other", ip: "172.21.0.9" }];
			},
		],
		[
			"no network at all",
			(c) => {
				c.networks = [];
			},
		],
		[
			"the host's processes",
			(c) => {
				security(c).pidMode = "host";
			},
		],
		[
			"the host's IPC",
			(c) => {
				security(c).ipcMode = "host";
			},
		],
		[
			"a host device",
			(c) => {
				security(c).devices = ["/dev/sda"];
			},
		],
		[
			"security options",
			(c) => {
				security(c).securityOpt = ["seccomp=unconfined"];
			},
		],
		[
			"root as the user",
			(c) => {
				security(c).user = "0:0";
			},
		],
		[
			"no user",
			(c) => {
				security(c).user = "";
			},
		],
	])("fails with %s", async (_what, change) => {
		withChange(change);
		expect(await apps.isDevContainer(ref)).toBeNull();
	});

	test("a named volume that is a bind of a host folder (driver options) fails", async () => {
		withChange(() => {});
		const volumes = await h.host.docker.volumes();
		vi.spyOn(h.host.docker, "volumes").mockResolvedValue(
			volumes.map((v) =>
				v.name === "hello-dev_node_modules"
					? { ...v, options: { type: "none", o: "bind", device: "/" } }
					: v,
			),
		);
		expect(await apps.isDevContainer(ref)).toBeNull();
	});

	test("a dev stack whose compose file was edited is no dev container, even when the container looks right", async () => {
		const text = (await h.service.composeGet("hello-dev")).text;
		vi.spyOn(h.service, "composeGet").mockResolvedValue({
			text: `${text}# edited\n`,
		} as never);
		expect(await apps.isDevContainer(ref)).toBeNull();
	});

	test("a failed proof makes the next call by name be asked about, a passed one trusts it again", async () => {
		expect(apps.appOfDevName("hello-dev-dev-1")).toBe("hello");
		withChange((c) => {
			security(c).privileged = true;
		});
		expect(await apps.isDevContainer(ref)).toBeNull();
		expect(apps.appOfDevName("hello-dev-dev-1")).toBeNull();
		vi.restoreAllMocks();
		expect(await apps.isDevContainer(ref)).toEqual({ app: "hello" });
		expect(apps.appOfDevName("hello-dev-dev-1")).toBe("hello");
	});

	test("exec: a call judged as the dev container that fails the proof runs nothing; the repeat is a call on any container", async () => {
		const run = vi.spyOn(h.host.docker, "exec");
		withChange((c) => {
			security(c).privileged = true;
		});
		await expect(
			apps.exec({
				container: "hello-dev-dev-1",
				argv: ["true"],
				timeoutSec: 5,
				judgedAsDev: true,
			}),
		).rejects.toThrow(/not what neod made \(it runs privileged\)/);
		expect(run).not.toHaveBeenCalled();
		// the repeat: by name it is no dev container now, so the caller classes it as any container (host terminal level) and the
		// answer carries the information label that it can reach the host
		const seen: unknown[] = [];
		const answer = await apps.exec({
			container: "hello-dev-dev-1",
			argv: ["true"],
			timeoutSec: 5,
			judgedAsDev: apps.appOfDevName("hello-dev-dev-1") !== null,
			beforeRun: (found) => seen.push(found),
		});
		expect(seen).toEqual([{ container: "hello-dev-dev-1", app: null }]);
		expect(answer.warning).toBe(
			"This container can reach the host (it runs privileged)",
		);
		expect(run).toHaveBeenCalledTimes(1);
	});

	test("exec: the container that `up` makes is proved again before anything runs in it", async () => {
		const run = vi.spyOn(h.host.docker, "exec");
		await h.host.docker.containerAction(ref, "stop");
		const copy = structuredClone(
			(await docker().containers({ project: "hello-dev", all: true })).find(
				(c) => c.service === "dev",
			),
		) as Record;
		let looks = 0;
		vi.spyOn(h.host.docker, "container").mockImplementation(async () => {
			looks += 1;
			// the first look is the one before `up`; after it the container is another one, privileged
			if (looks > 1) security(copy).privileged = true;
			return copy;
		});
		await expect(
			apps.exec({
				container: "hello-dev-dev-1",
				argv: ["true"],
				timeoutSec: 5,
				judgedAsDev: true,
			}),
		).rejects.toThrow(/was started but it is not what neod made/);
		expect(run).not.toHaveBeenCalled();
	});
});

describe("release", () => {
	test("happy path: snapshot, build, a prod stack made once, deployed and healthy", async () => {
		await create("hello");
		h.now.value += 1000;
		const first = await apps.release({
			name: "hello",
			message: "first cut",
			actor: "assistant",
		});
		expect(first).toEqual({ address: "https://hello.lab.test", build: 1 });
		const prod = h.service.store.byName("hello");
		expect(prod?.deployedRev).not.toBeNull();
		expect((await h.service.composeGet("hello")).text).toBe(
			prodCompose("hello"),
		);
		expect(internals.at(-1)).toEqual({
			name: "hello",
			label: "hello",
			service: "app",
			port: 3000,
			access: { kind: "any" },
			auth: "neo",
		});
		const containers = await docker().containers({ project: "hello" });
		expect(containers.find((c) => c.service === "app")).toMatchObject({
			state: "running",
			labels: { "dev.neo.app": "hello", "dev.neo.app.role": "prod" },
		});
		expect(h.images.store.byName("hello")?.lastActivityAt).toBe(h.now.value);
		// the snapshot carries the message; a second release without one says "release <n>"
		const second = await apps.release({ name: "hello", actor: "assistant" });
		expect(second.build).toBe(2);
		expect(
			h.service.store.list().filter((s) => s.name === "hello"),
		).toHaveLength(1);
		expect(internals.filter((i) => i.name === "hello")).toHaveLength(1);
		expect(await apps.undo({ name: "hello" })).toEqual({
			snapshots: [
				{ id: 3, label: "release 2" },
				{ id: 2, label: "first cut" },
				{ id: 1, label: "created from fullstack" },
			],
		});
		expect(audits.map((a) => a.action)).toEqual([
			"app.create",
			"app.release",
			"app.release",
		]);
	});

	test("a failing build: the answer ends with the log, no stack is made", async () => {
		await create("hello");
		vi.spyOn(h.host.docker, "buildImage").mockRejectedValueOnce(
			new NeoError("INVALID", "npm ERR! build exploded"),
		);
		let message = "";
		try {
			await apps.release({ name: "hello", actor: "assistant" });
		} catch (error) {
			message = (error as Error).message;
		}
		expect(message).toMatch(
			/The build #1 of hello failed: npm ERR! build exploded/,
		);
		expect(message).toContain("Building local/hello:b1 and local/hello:latest");
		expect(h.service.store.byName("hello")).toBeNull();
	});

	test("a failing health check: the answer says so and ends with the log of the container", async () => {
		await create("hello");
		const real = docker().containers.bind(docker());
		vi.spyOn(h.host.docker, "containers").mockImplementation(async (filter) =>
			(await real(filter)).map((c) =>
				c.service === "app" ? { ...c, health: "unhealthy" as const } : c,
			),
		);
		await expect(
			apps.release({ name: "hello", actor: "assistant" }),
		).rejects.toThrow(
			/hello did not become healthy \(the health check fails\)/,
		);
	});

	test("a container that never becomes healthy ends at the wait", async () => {
		await create("hello");
		const real = docker().containers.bind(docker());
		vi.spyOn(h.host.docker, "containers").mockImplementation(async (filter) =>
			(await real(filter)).map((c) =>
				c.service === "app" ? { ...c, health: "starting" as const } : c,
			),
		);
		apps = make({ healthWaitMs: 60 });
		await expect(
			apps.release({ name: "hello", actor: "assistant" }),
		).rejects.toThrow(/was not healthy after/);
	});

	test("a stack named like the app that is not its prod stack is not deployed over", async () => {
		await create("hello");
		await h.service.create({
			opId: opId(),
			name: "hello",
			source: { kind: "inline" },
			compose:
				"services:\n  web:\n    image: busybox:1.36\n    command: sleep 3600\n",
			tags: [],
			description: "",
			env: [],
			internal: null,
			publicHostname: null,
			deploy: false,
		});
		const deploy = vi.spyOn(h.service, "deploy");
		await expect(
			apps.release({ name: "hello", actor: "assistant" }),
		).rejects.toThrow(/not the prod stack of this app/);
		expect(deploy).not.toHaveBeenCalled();
	});
});

describe("undo", () => {
	test("lists the snapshots without a number and restores one, saving the current files first", async () => {
		await create("hello");
		const file = join(folder("hello"), "README.md");
		const original = readFileSync(file, "utf8");
		writeFileSync(file, "changed by the assistant\n");
		writeFileSync(join(folder("hello"), "extra.txt"), "new file\n");
		expect(await apps.snapshot("hello", "work in progress")).toEqual({
			id: 2,
			note: null,
		});
		const listed = await apps.undo({ name: "hello" });
		expect(listed).toEqual({
			snapshots: [
				{ id: 2, label: "work in progress" },
				{ id: 1, label: "created from fullstack" },
			],
		});
		// listing restored nothing
		expect(readFileSync(file, "utf8")).toBe("changed by the assistant\n");

		const restored = await apps.undo({ name: "hello", snapshot: 1 });
		expect(restored).toEqual({ restored: "created from fullstack" });
		expect(readFileSync(file, "utf8")).toBe(original);
		expect(existsSync(join(folder("hello"), "extra.txt"))).toBe(false);
		// the state before the undo was saved, so the undo can be undone
		expect(await apps.undo({ name: "hello" })).toEqual({
			snapshots: [
				{ id: 3, label: "before undo to 1" },
				{ id: 2, label: "work in progress" },
				{ id: 1, label: "created from fullstack" },
			],
		});
		await apps.undo({ name: "hello", snapshot: 3 });
		expect(readFileSync(file, "utf8")).toBe("changed by the assistant\n");
	});

	test("an unknown snapshot says which ones exist; node_modules and dist are neither saved nor restored over", async () => {
		await create("hello");
		await expect(apps.undo({ name: "hello", snapshot: 9 })).rejects.toThrow(
			/has no snapshot 9; the ones it has are 1/,
		);
		mkdirSync(join(folder("hello"), "node_modules", "pkg"), {
			recursive: true,
		});
		writeFileSync(join(folder("hello"), "node_modules", "pkg", "i.js"), "x");
		writeFileSync(join(folder("hello"), "dist.txt"), "kept in the snapshot");
		await apps.snapshot("hello", "with modules");
		await apps.undo({ name: "hello", snapshot: 1 });
		// installed packages are the dev stack's volume: an undo leaves them alone
		expect(
			existsSync(join(folder("hello"), "node_modules", "pkg", "i.js")),
		).toBe(true);
		expect(existsSync(join(folder("hello"), "dist.txt"))).toBe(false);
	});
});

describe("ensureLocal", () => {
	test("an app that is local needs nothing; an offloaded one is loaded back through the module that is attached", async () => {
		await create("hello");
		expect(await apps.ensureLocal("hello")).toBeNull();
		const row = h.images.store.byName("hello");
		h.images.store.update(row?.id as string, { appState: "offloaded" });
		await expect(apps.ensureLocal("hello")).rejects.toThrow(/not set up/);
		apps.attachLoadBack(async (name) => {
			h.images.store.update(row?.id as string, { appState: "local" });
			return `${name} came back`;
		});
		expect(await apps.ensureLocal("hello")).toBe("hello came back");
		expect(await apps.ensureLocal("hello")).toBeNull();
	});
});
