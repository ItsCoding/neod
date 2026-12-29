import { randomUUID } from "node:crypto";
import { chmod, mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type {
	BoxedDocker,
	ContainerRecord,
	DockerDriver,
	ExecResult,
} from "@neo/host";
import {
	type BoxId,
	type CreateStackInput,
	NeoError,
	type RiskCode,
	type StackDataPlace,
	splitRiskKey,
} from "@neo/shared";
import { reachesHostOf } from "../access/container-risk.js";
import type { ImageProjectService } from "../docker/image-projects/service.js";
import type { ProjectRow } from "../docker/image-projects/store.js";
import type { JobService } from "../jobs/service.js";
import type { Publishing } from "../publishing/service.js";
import type { StackFiles } from "../stacks/files-snapshot.js";
import type { ProxyIpam } from "../stacks/ipam.js";
import type { StackService } from "../stacks/service.js";
import { type AppActivity, createActivity } from "./activity.js";
import { devCompose, prodCompose } from "./compose.js";
import {
	APP_LABEL,
	APP_NETWORK_LABEL,
	APP_ROLE_LABEL,
	APP_SNAPSHOT_EXCLUDES,
	AppName,
	appNetworkName,
	DEV_PORT,
	devStackName,
	PROD_PORT,
} from "./contract.js";
import { previewAddressOf } from "./network.js";
import {
	listTemplateFiles,
	TEMPLATE_IDS,
	TEMPLATE_RULES,
	type TemplateId,
	templateDir,
} from "./templates.js";

// The app service (spec sections 2 and 3): an app is an image project (`app_template` set) plus two ordinary stacks, `<name>-dev`
// and `<name>`. This module does the plumbing on top of the image project, stack and file-snapshot services; it makes no stack or
// image of its own. The tools and the router call it; the idle sweep and the offload read its activity.

/** The refs of an app's snapshots: `refs/neo/app/<n>`. Not `refs/neo/r<n>` or `b<n>`, which stack retention and builds own. */
const SNAPSHOT_PREFIX = "refs/neo/app/";
const LOG_TAIL_LINES = 40;
const DEFAULT_BUILD_WAIT_MS = 30 * 60_000;
const DEFAULT_HEALTH_WAIT_MS = 120_000;

export interface SnapshotView {
	/** What `app_undo` takes as `snapshot`. */
	id: number;
	label: string;
}

/** One app as the Apps list shows it. */
export interface AppView {
	name: string;
	template: string;
	state: "local" | "offloading" | "offloaded";
	/** The share an offloaded app is on. */
	share: string | null;
	/** Milliseconds since the epoch of the last activity (the creation when there was none). */
	lastActivityAt: number;
	/** The folder of the app's files (where it is when it is local). */
	folder: string;
	/** The internal address of the preview, or null (offloaded, or the gateway has no names). */
	preview: string | null;
	/** The internal address of the released app, or null (not released yet, or no names). */
	address: string | null;
}

export interface AppDeps {
	images: ImageProjectService;
	/** The snapshots of image projects' files (the same instance the image projects use). */
	files: StackFiles;
	stacks: Pick<
		StackService,
		| "create"
		| "deploy"
		| "action"
		| "validate"
		| "composeGet"
		| "delete"
		| "store"
		| "dataPlaces"
	>;
	publishing: Pick<Publishing, "addInternal">;
	jobs: Pick<JobService, "ended" | "get" | "logLines">;
	docker: Pick<
		DockerDriver,
		| "containers"
		| "container"
		| "logs"
		| "exec"
		| "networks"
		| "createNetwork"
		| "removeNetwork"
		| "volumes"
	>;
	/** The Docker of the other boxes: a command can run in one of their containers. */
	dockers?: BoxedDocker;
	/** Gives the dev server its address on the network of its own (it is not on neo-proxy). */
	ipam: Pick<ProxyIpam, "assignExternal">;
	clock(): number;
	/** Throws when the folder is not on this machine's own disk (a NAS share or a network file system): an app lives only on local disk. */
	assertLocalFolder?(dir: string): Promise<void>;
	/** `apps.root`: the folder new apps go in; null is the default place (`<NEO_STACKS_ROOT>/.images`). */
	appsRoot(): string | null;
	/** The user the dev server runs as (the one that owns the files it writes in the app folder). */
	owner: { uid: number; gid: number };
	/** The internal address of a name (`https://<label>.<names>`), or null while the gateway has no names. */
	addressOf(label: string): string | null;
	audit?(entry: { actor: string; action: string; target: string }): void;
	/** Milliseconds between two looks at a build or a container (default 500). */
	pollMs?: number;
	buildWaitMs?: number;
	healthWaitMs?: number;
	/** How long a call of `exec` waits for a stopped dev container to run (default 60 s). */
	startWaitMs?: number;
}

export interface AppService {
	create(input: {
		name: string;
		template: string;
		actor: string;
		/** Where the app's data goes (default: the system disk). */
		dataPlace?: StackDataPlace;
	}): Promise<{ preview: string; rules: string; loadedBack?: string }>;
	release(input: {
		name: string;
		message?: string;
		actor: string;
	}): Promise<{ address: string; build: number; loadedBack?: string }>;
	undo(input: {
		name: string;
		snapshot?: number;
	}): Promise<
		| { snapshots: SnapshotView[]; loadedBack?: string }
		| { restored: string; loadedBack?: string }
	>;
	/** Takes a snapshot of the app's files now; `label` says why. Null (and a note) when the files could not be versioned. */
	snapshot(
		name: string,
		label: string,
	): Promise<{ id: number | null; note: string | null }>;
	touch(name: string): void;
	/** The id of the app's dev container (any state), or null. */
	devContainerOf(name: string): Promise<string | null>;
	/** Whether the container (id or name) is the dev container neo made for an app: its labels, its stack, its compose file, its privileges and its mounts, from a fresh inspect. */
	isDevContainer(ref: string): Promise<{ app: string } | null>;
	/** The row of the app; throws "<name> is not an app." for anything else. */
	require(name: string): ProjectRow;
	/** The app's folder. */
	folderOf(name: string): string;
	/**
	 * Every app tool, `container_exec` on a dev container and `files_*` on an app's scope call this first: an app that was
	 * offloaded to a share is loaded back (milestone A2 task 5). Returns the sentence to tell the caller, or null.
	 */
	ensureLocal(name: string): Promise<string | null>;
	/** Set by the offload module: how an offloaded app comes back. */
	attachLoadBack(load: (name: string) => Promise<string>): void;
	/** Removes the app's own network (`neo-app-<name>`) once its dev stack is gone; one that is in use or not neo's stays. */
	removePreviewNetwork(name: string): Promise<void>;
	/**
	 * Makes the dev stack `<name>-dev` again (an offloaded app has none) and starts it, with the same internal name and the same
	 * acknowledgement as `create`. A stack made here that cannot start is removed again.
	 */
	recreateDevStack(name: string): Promise<void>;
	/** Every app, by name. */
	list(): AppView[];
	activity: AppActivity;
	/** Whether `name` is an app (a store lookup, no Docker call): the sync fact the class of a `container_exec` call is judged on. */
	isApp(name: string): boolean;
	/**
	 * The app whose dev container `ref` is named like (`<app>-dev-dev-1`), when that is an app; a store lookup only, so a tool can
	 * ask for its class synchronously. The labels have the last word (`isDevContainer`), this only says which class to ask for.
	 */
	appOfDevName(ref: string): string | null;
	/**
	 * `docker exec` in a container by name or id. The dev container of an app: the app is loaded back if it was offloaded, its
	 * activity is set, and a stopped dev stack is started first (at most 60 s). Any other container must be running.
	 */
	exec(input: {
		container: string;
		argv: string[];
		workdir?: string;
		timeoutSec: number;
		/**
		 * The class the call was given before it got here rested on the container being an app's dev container (by its name).
		 * When the container is not one, by its labels, stack and mounts, nothing runs.
		 */
		judgedAsDev: boolean;
		/** The box the caller named ("local": this server); without one only this server's containers are run in. */
		box?: BoxId;
		/** Called once the container is found and proven, before anything starts or runs: the caller's policy and audit. */
		beforeRun?(found: {
			container: string;
			app: string | null;
			/** The name of the box, for a container of another one. */
			box?: string;
		}): void;
	}): Promise<ExecAnswer>;
}

export interface ExecAnswer {
	result: ExecResult;
	/** The container's name. */
	container: string;
	/** The app, when the container is its dev container. */
	app: string | null;
	/** The name of the box, when the command ran on another one. */
	box?: string;
	/** "The app was loaded back from <share>." when this call did it. */
	loadedBack: string | null;
	/** The dev stack was stopped and this call started it. */
	started: boolean;
	/** "This container can reach the host (why)" for a container that is not a dev container and looks that way; information only. */
	warning: string | null;
}

/** Stdout and stderr of `container_exec` are cut at this many bytes each. */
export const EXEC_MAX_BYTES = 16 * 1024;
/** How long a call waits for a stopped dev container to run. */
const DEFAULT_START_WAIT_MS = 60_000;

/**
 * The flags (`code|service|detail`) the compose check may find in the dev stack, and nothing else: the bind of the app folder
 * (by its real path) and the two neo labels `dev.neo.app` and `dev.neo.app.role`, which the check flags in every compose file
 * because a label of neo's own could spoof a stack (`risk.ts`, M-f).
 */
export function devStackFlags(folderReal: string): string[] {
	return [`bind_outside_roots|dev|${folderReal}`, ...labelFlags(["dev"])];
}

/** The same for the prod stack: only the two neo labels of its `app` service. */
export function prodStackFlags(): string[] {
	return labelFlags(["app"]);
}

const labelFlags = (services: string[]): string[] =>
	services.flatMap((service) => [
		`unreviewed_option|${service}|label:${APP_LABEL}`,
		`unreviewed_option|${service}|label:${APP_ROLE_LABEL}`,
	]);

/**
 * What the app service acknowledges when it deploys one of an app's stacks: the codes of the flags the compose check found, which
 * must all be in `allowed`, spelled out. Any other flag, the same flag for another path or another service, is refused and nothing
 * is acknowledged: the acknowledgement covers exactly the app's folder and neo's own labels. `allowed` names the settings; how
 * the folder is used and what a label says are the template's.
 */
export function acknowledgementFor(
	riskKeys: string[],
	allowed: string[],
): RiskCode[] {
	const codes = new Set<RiskCode>();
	for (const key of riskKeys) {
		const { base, code } = splitRiskKey(key);
		if (!allowed.includes(base))
			throw new NeoError(
				"INVALID",
				`The compose file of the app asks for more than its folder and neod's labels (${base.slice(0, 200)}); nothing was acknowledged`,
			);
		codes.add(code as RiskCode);
	}
	return [...codes];
}

/** What a deploy of the app builder ticks: the codes, and the flags of the check they were read from. */
type Ticks = { acknowledge: RiskCode[]; shown: string[] };

/** The ticks for the flags of a check, which must all be among `allowed`. */
const ticksFor = (riskKeys: string[], allowed: string[]): Ticks => ({
	acknowledge: acknowledgementFor(riskKeys, allowed),
	shown: riskKeys,
});

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

const FINAL_BUILD = new Set(["succeeded", "failed", "cancelled", "removed"]);

const isNamed = (c: ContainerRecord, ref: string): boolean =>
	c.name === ref || (/^[a-f0-9]{12,64}$/.test(ref) && c.id.startsWith(ref));

export function createAppService(deps: AppDeps): AppService {
	const { images, files, stacks, jobs, docker } = deps;
	const pollMs = deps.pollMs ?? 500;
	const activity = createActivity(images.store, deps.clock);
	let loadBack: ((name: string) => Promise<string>) | null = null;

	const audit = (actor: string, action: string, target: string) =>
		deps.audit?.({ actor, action, target });

	const notApp = (name: string) =>
		new NeoError("NOT_FOUND", `${name} is not an app.`);

	function requireApp(name: string): ProjectRow {
		const row = images.store.byName(name);
		if (!row || row.appTemplate === null) throw notApp(name);
		return row;
	}

	const folderOfRow = (row: ProjectRow) => images.folderOf(row);

	/** The tail of a job's log: what a person needs to see why a build or a deploy failed. */
	function logTail(jobId: string | null): string {
		if (!jobId) return "";
		try {
			const { total } = jobs.logLines(jobId, 0, 1, true);
			const { lines } = jobs.logLines(
				jobId,
				Math.max(0, total - LOG_TAIL_LINES),
				LOG_TAIL_LINES,
				true,
			);
			return lines.join("\n");
		} catch {
			return "";
		}
	}

	async function containersOf(): Promise<ContainerRecord[]> {
		return docker.containers({ all: true });
	}

	async function copyTemplate(
		template: TemplateId,
		folder: string,
	): Promise<void> {
		const from = templateDir(template);
		for (const file of await listTemplateFiles(template)) {
			if (file.path.split("/").includes("..") || file.path.startsWith("/"))
				throw new NeoError("INTERNAL", "a template file has an unsafe path");
			const to = join(folder, file.path);
			await mkdir(dirname(to), { recursive: true, mode: 0o2775 });
			await writeFile(to, await readFile(join(from, file.path)));
			// group-writable like the other project files; an executable template file stays executable
			await chmod(to, file.mode & 0o111 ? 0o775 : 0o664);
		}
	}

	async function snapshot(
		name: string,
		label: string,
	): Promise<{ id: number | null; note: string | null }> {
		const row = requireApp(name);
		const existing = await files.list(row.id, SNAPSHOT_PREFIX);
		const numbered = existing
			.map((s) => ({
				...s,
				n: Number(s.ref.slice(SNAPSHOT_PREFIX.length)),
			}))
			.filter((s) => Number.isInteger(s.n))
			.sort((a, b) => b.n - a.n);
		const next = (numbered[0]?.n ?? 0) + 1;
		const result = await files.snapshot({
			id: row.id,
			dir: folderOfRow(row),
			rev: next,
			excludePaths: [...APP_SNAPSHOT_EXCLUDES],
			rules: { alwaysExclude: [] },
			previousCommit: numbered[0]?.commit ?? null,
			refName: `${SNAPSHOT_PREFIX}${next}`,
			label,
		});
		return result.commit === null
			? { id: null, note: result.note }
			: { id: next, note: null };
	}

	async function listSnapshots(row: ProjectRow): Promise<SnapshotView[]> {
		return (await files.list(row.id, SNAPSHOT_PREFIX))
			.map((s) => ({
				id: Number(s.ref.slice(SNAPSHOT_PREFIX.length)),
				label: s.label,
				commit: s.commit,
			}))
			.filter((s) => Number.isInteger(s.id))
			.sort((a, b) => b.id - a.id)
			.map(({ id, label }) => ({ id, label }));
	}

	async function addressOrFail(label: string): Promise<string> {
		return (
			deps.addressOf(label) ??
			`(the gateway has no names yet; the internal name ${label} is set)`
		);
	}

	/** Takes back what `create` made before the dev stack exists, quietly: the original error is the answer. */
	async function rollback(
		name: string,
		devCreated: boolean,
	): Promise<string | null> {
		try {
			if (devCreated)
				await stacks
					.delete({
						name: devStackName(name),
						confirm: devStackName(name),
						removeVolumes: true,
						removeProjectDir: true,
						opId: randomUUID(),
					})
					.then((r) => jobs.ended(r.jobId));
		} catch {
			// a stack that cannot be removed stays; the owner sees it in the Docker app
		}
		try {
			await removePreviewNetwork(name);
		} catch {
			// the same
		}
		try {
			await images.delete(name);
		} catch (error) {
			// the project stays, with whatever is left of its folder: the name is taken until the owner removes it in the Docker app
			return `The project ${name} could not be removed and stays in the Docker app (${error instanceof Error ? error.message.slice(0, 200) : "unknown reason"}); remove it there before using the name again.`;
		}
		return null;
	}

	async function waitForBuild(project: ProjectRow, number: number) {
		const deadline = Date.now() + (deps.buildWaitMs ?? DEFAULT_BUILD_WAIT_MS);
		for (;;) {
			const row = images.store.build(project.id, number);
			if (!row) throw new NeoError("NOT_FOUND", "The build disappeared");
			if (FINAL_BUILD.has(row.state)) return row;
			if (Date.now() > deadline)
				throw new NeoError(
					"UNAVAILABLE",
					`The build #${number} of ${project.name} is still ${row.state} after ${Math.round((deps.buildWaitMs ?? DEFAULT_BUILD_WAIT_MS) / 60_000)} minutes; it keeps going in the background (see image_projects_list).`,
				);
			if (row.jobId) await jobs.ended(row.jobId);
			else await sleep(pollMs);
			// the job has returned, the row says what it did; a row that is still not final is looked at again
			if (!FINAL_BUILD.has(images.store.build(project.id, number)?.state ?? ""))
				await sleep(pollMs);
		}
	}

	async function waitHealthy(name: string): Promise<void> {
		const wait = deps.healthWaitMs ?? DEFAULT_HEALTH_WAIT_MS;
		const deadline = Date.now() + wait;
		for (;;) {
			const app = (await docker.containers({ project: name, all: true })).find(
				(c) => c.service === "app",
			);
			if (app) {
				const failed =
					app.health === "unhealthy" ||
					app.state === "exited" ||
					app.state === "dead";
				if (failed)
					throw new NeoError(
						"INVALID",
						`${name} did not become healthy (${app.health === "unhealthy" ? "the health check fails" : `the container is ${app.state}`}). The end of its log:\n${await containerLog(app.id)}`,
					);
				if (
					app.state === "running" &&
					(app.health === "healthy" || app.health === null)
				)
					return;
			}
			if (Date.now() > deadline)
				throw new NeoError(
					"UNAVAILABLE",
					`${name} was not healthy after ${Math.round(wait / 1000)} s. The end of its log:\n${app ? await containerLog(app.id) : "(no container)"}`,
				);
			await sleep(pollMs);
		}
	}

	/** The network record of an app's dev network, when it is neo's (the label names the app). */
	async function previewNetwork(name: string) {
		const net = (await docker.networks()).find(
			(n) => n.name === appNetworkName(name),
		);
		return net && net.labels[APP_NETWORK_LABEL] === name ? net : null;
	}

	/** Makes the app's own network (once) and returns the address the dev container has on it. */
	async function ensurePreviewNetwork(name: string): Promise<string> {
		const existing = (await docker.networks()).find(
			(n) => n.name === appNetworkName(name),
		);
		if (existing && existing.labels[APP_NETWORK_LABEL] !== name)
			throw new NeoError(
				"CONFLICT",
				`A network named ${appNetworkName(name)} exists that neod did not make for this app`,
			);
		if (!existing)
			await docker.createNetwork({
				name: appNetworkName(name),
				internal: false,
				labels: { "dev.neo.managed": "1", [APP_NETWORK_LABEL]: name },
			});
		const net = await previewNetwork(name);
		if (!net)
			throw new NeoError(
				"UNAVAILABLE",
				`The network ${appNetworkName(name)} could not be made`,
			);
		return previewAddressOf(net);
	}

	/** Removes the app's own network; a network that is not neo's, is not there or is still in use stays. */
	async function removePreviewNetwork(name: string): Promise<void> {
		const net = await previewNetwork(name);
		if (net) await docker.removeNetwork(net.name);
	}

	const dataPlaceOf = (stack: string): StackDataPlace => {
		const row = stacks.store.byName(stack);
		return (row && stacks.dataPlaces?.of(row.id)) ?? "system";
	};

	/**
	 * Makes the dev stack `<name>-dev` (not deployed yet) with its internal name behind the neo sign-in, and returns what the deploy
	 * acknowledges. What the owner acknowledges is read from the compose check, not assumed: it must be the bind of this folder
	 * and neo's two labels, nothing else.
	 */
	async function makeDevStack(
		name: string,
		appFolder: string,
		made: { dev: boolean },
		dataPlace: StackDataPlace,
	): Promise<Ticks> {
		const devName = devStackName(name);
		const previewIp = await ensurePreviewNetwork(name);
		const compose = devCompose(
			name,
			appFolder,
			deps.owner.uid,
			deps.owner.gid,
			previewIp,
		);
		await stacks.create({
			opId: randomUUID(),
			name: devName,
			source: { kind: "inline" },
			compose,
			tags: ["app"],
			description: `Dev stack of the app ${name}`,
			env: [],
			internal: null,
			publicHostname: null,
			deploy: false,
			...(dataPlace === "system" ? {} : { dataPlace }),
		} as CreateStackInput);
		made.dev = true;
		// the address of the preview is on the app's own network; the route goes there, and the deploy does not put `dev` on neo-proxy
		const stackId = stacks.store.byName(devName)?.id;
		if (!stackId)
			throw new NeoError("INTERNAL", "the dev stack was made but is not there");
		deps.ipam.assignExternal(stackId, "dev", previewIp);
		await deps.publishing.addInternal({
			name: devName,
			label: devName,
			service: "dev",
			port: DEV_PORT,
			access: { kind: "any" },
			auth: "neo",
		});
		const check = await stacks.validate({ name: devName, text: compose });
		return ticksFor(
			okFlags(devName, check),
			devStackFlags(await realpath(appFolder)),
		);
	}

	/** The flags of a compose check that passed; a check that did not pass is the answer. */
	function okFlags(
		stack: string,
		check: {
			ok: boolean;
			issues: { severity: string; message: string }[];
			riskKeys?: string[] | undefined;
		},
	): string[] {
		if (!check.ok)
			throw new NeoError(
				"INVALID",
				`The compose file of ${stack} does not pass the check: ${check.issues.find((i) => i.severity === "error")?.message ?? "unknown reason"}`,
			);
		return check.riskKeys ?? [];
	}

	async function containerLog(id: string): Promise<string> {
		const lines: string[] = [];
		const handle = docker.logs(
			[id],
			{ tail: LOG_TAIL_LINES, follow: false },
			(l) => lines.push(l.text),
		);
		await handle.done.catch(() => {});
		return lines.join("\n");
	}

	/** Deploys a stack and waits for its job; a failed job is an error with the end of its log. */
	async function deployAndWait(
		stack: string,
		ticks: Ticks,
		message: string,
	): Promise<void> {
		const started = await stacks.deploy({
			name: stack,
			opId: randomUUID(),
			...ticks,
			message,
		});
		await jobs.ended(started.jobId);
		const view = jobs.get(started.jobId);
		// a deploy that waits for the owner ends its job well and starts nothing
		if (view?.result?.result === "needs-approval")
			throw new NeoError(
				"INVALID",
				`The deploy of ${stack} waits for your approval on the stack's page`,
			);
		if (view?.state !== "succeeded")
			throw new NeoError(
				"INVALID",
				`The deploy of ${stack} failed: ${view?.message || "no reason given"}\n${logTail(started.jobId)}`.trim(),
			);
	}

	/**
	 * Why a container is not the dev container neo made, or null when it is. `safe` (no approval) rests on this: the dev stack is an
	 * ordinary stack the owner (or an approved `stack_update`) can edit, and an edit that adds `privileged`, the host's network or a
	 * bind of the host must not turn into a standing approval for every command. So the deployed compose file must be exactly the one
	 * neo makes for this app, and the container as Docker has it must have no more than that file gives: no privileges, no host
	 * namespaces, no devices, no added capabilities, the app's own user (not root), the network of the app, and only its folder and
	 * its two plain named volumes.
	 */
	async function devProblem(
		app: string,
		row: ProjectRow,
		c: ContainerRecord,
	): Promise<string | null> {
		const s = c.security;
		if (!s || !c.mounts) return "its privileges or mounts are not known";
		if (s.privileged) return "it runs privileged";
		if (s.capAdd.length > 0) return "it adds capabilities";
		if (s.networkMode !== appNetworkName(app))
			return `it uses the network mode ${s.networkMode || "(none)"}`;
		// NetworkMode alone is not enough: `docker network connect` (or a compose file that gives it neo-proxy again) adds a network
		const others = c.networks.filter((n) => n.name !== appNetworkName(app));
		if (others.length > 0 || c.networks.length !== 1)
			return `it is on the network ${others[0]?.name ?? "(none)"}`;
		if (s.pidMode !== "") return `it uses the PID mode ${s.pidMode}`;
		if (!["", "private", "shareable"].includes(s.ipcMode))
			return `it uses the IPC mode ${s.ipcMode}`;
		if (s.utsMode !== "" || s.usernsMode !== "")
			return "it shares a namespace with the host";
		if (s.devices.length > 0) return "it may use host devices";
		if (s.securityOpt.length > 0) return "it has security options set";
		if (s.user !== `${deps.owner.uid}:${deps.owner.gid}`)
			return "it does not run as the user of the app";
		const folder = folderOfRow(row);
		const real = await realpath(folder).catch(() => folder);
		const stack = devStackName(app);
		const volumes = [
			{ name: `${stack}_node_modules`, target: "/app/node_modules" },
			{ name: `${stack}_npm-cache`, target: "/npm-cache" },
		];
		const known = await docker.volumes();
		for (const m of c.mounts) {
			if (m.type === "bind") {
				if (
					m.target !== "/app" ||
					(resolve(m.source) !== resolve(folder) &&
						resolve(m.source) !== resolve(real))
				)
					return `it mounts ${m.source.slice(0, 120)}`;
				continue;
			}
			if (!volumes.some((v) => v.name === m.volume && v.target === m.target))
				return `it mounts the volume ${m.volume ?? m.target}`;
			// a named volume of the local driver can be a bind of any host folder (`driver_opts`): only a plain one is accepted
			const volume = known.find((v) => v.name === m.volume);
			if (
				!volume ||
				volume.driver !== "local" ||
				Object.keys(volume.options).length > 0
			)
				return `the volume ${m.volume} is not a plain volume`;
		}
		const net = await previewNetwork(app);
		if (!net) return "its network is gone";
		const expected = devCompose(
			app,
			folder,
			deps.owner.uid,
			deps.owner.gid,
			previewAddressOf(net),
		);
		const text = (await stacks.composeGet(stack).catch(() => null))?.text;
		if (text !== expected)
			return "the dev stack was changed from what neod made for the app";
		return null;
	}

	/** The apps whose dev container failed the proof last time (the next call by name is asked about) and why. */
	const distrust = new Map<string, string>();

	async function proveDev(ref: string): Promise<{ app: string } | null> {
		if (ref === "") return null;
		const listed = (await containersOf()).find(
			(c) => c.id === ref || c.id.startsWith(ref) || c.name === ref,
		);
		if (!listed) return null;
		const app = listed.labels[APP_LABEL];
		if (!app || listed.labels[APP_ROLE_LABEL] !== "dev") return null;
		const row = images.store.byName(app);
		if (!row || row.appTemplate === null) return null;
		// the labels are text anyone can put in a compose file: the container must be the `dev` service of the app's own dev stack
		if (listed.project !== devStackName(app) || listed.service !== "dev")
			return null;
		// from here it says it is the dev container of this app: a fresh look at it decides
		const fresh = await docker.container(listed.id).catch(() => null);
		const problem = fresh
			? await devProblem(app, row, fresh).catch(
					(error) =>
						`it could not be checked (${error instanceof Error ? error.message.slice(0, 100) : "error"})`,
				)
			: "it is gone";
		if (problem !== null) {
			distrust.set(app, problem);
			return null;
		}
		distrust.delete(app);
		return { app };
	}

	/**
	 * The container `ref` when it is one of another box, else null (then it is looked for on this server as before). A named box
	 * is where it is looked for. Without one, a container of that name or id on another box is refused: the caller says which.
	 */
	async function onAnotherBox(ref: string, box: BoxId | undefined) {
		const { dockers } = deps;
		if (box === "local" || (!box && !dockers?.boxes().length)) return null;
		if (!dockers) throw new NeoError("NOT_FOUND", "There is no such box");
		if (box) dockers.on(box);
		const away = (await dockers.remote.containers({ all: true })).filter(
			(c) => isNamed(c, ref) && (!box || c.box === box),
		);
		// a command never goes to another box that the call did not name: the approval shows what was named
		if (!box) {
			if (away.length === 0) return null;
			// the names before the next wait: a box may be removed in it, and then it has none
			const names = [...new Set(away.map((c) => c.box))].map((b) =>
				dockers.nameOf(b),
			);
			const here = (await containersOf()).some((c) => isNamed(c, ref));
			throw new NeoError(
				"INVALID",
				`Say which box: ${ref} is on ${[...(here ? ["this server"] : []), ...names].join(" and ")}.`,
			);
		}
		if (away.length > 1)
			throw new NeoError(
				"INVALID",
				`More than one container matches ${ref}; use its full id.`,
			);
		const found = away[0];
		if (!found)
			throw new NeoError("NOT_FOUND", `There is no container ${ref}.`);
		return {
			name: dockers.nameOf(found.box),
			found,
			driver: dockers.on(found.box),
		};
	}

	const service: AppService = {
		activity,
		removePreviewNetwork,
		attachLoadBack(load) {
			loadBack = load;
		},
		require: requireApp,
		folderOf: (name) => folderOfRow(requireApp(name)),
		touch(name) {
			activity.touch(name);
		},

		async ensureLocal(name) {
			const row = requireApp(name);
			if (row.appState === "local") return null;
			// the offload holds the files still: nothing may write to them, start the dev server or release a half-read tree
			if (row.appState === "offloading")
				throw new NeoError(
					"CONFLICT",
					`${name} is being moved to ${row.offloadShare ?? "a share"}; try again in a minute.`,
				);
			if (!loadBack)
				throw new NeoError(
					"UNAVAILABLE",
					`${name} is offloaded and loading it back is not set up`,
				);
			return loadBack(name);
		},

		list() {
			return images.store
				.apps()
				.sort((a, b) => a.name.localeCompare(b.name))
				.map((row) => ({
					name: row.name,
					template: row.appTemplate ?? "",
					state: row.appState,
					share: row.offloadShare,
					lastActivityAt: row.lastActivityAt ?? row.createdAt,
					folder: folderOfRow(row),
					preview:
						row.appState === "local" &&
						stacks.store.byName(devStackName(row.name))
							? deps.addressOf(devStackName(row.name))
							: null,
					address: stacks.store.byName(row.name)
						? deps.addressOf(row.name)
						: null,
				}));
		},

		async recreateDevStack(name) {
			const appFolder = folderOfRow(requireApp(name));
			const made = { dev: false };
			try {
				const ticks = await makeDevStack(
					name,
					appFolder,
					made,
					dataPlaceOf(name),
				);
				await deployAndWait(devStackName(name), ticks, "loaded back");
			} catch (error) {
				if (made.dev)
					await stacks
						.delete({
							name: devStackName(name),
							confirm: devStackName(name),
							removeVolumes: true,
							removeProjectDir: true,
							opId: randomUUID(),
						})
						.then((r) => jobs.ended(r.jobId))
						.catch(() => {});
				await removePreviewNetwork(name).catch(() => {});
				throw error;
			}
		},

		async create({ name, template, actor, dataPlace = "system" }) {
			const parsedName = AppName.safeParse(name);
			if (!parsedName.success)
				throw new NeoError(
					"INVALID",
					"An app name has 2 to 36 characters: lower case letters, digits and inner dashes.",
				);
			if (!(TEMPLATE_IDS as readonly string[]).includes(template))
				throw new NeoError(
					"INVALID",
					`Unknown template ${template}; use one of ${TEMPLATE_IDS.join(", ")}.`,
				);
			if (dataPlace !== "system") await stacks.dataPlaces?.check(dataPlace);
			const devName = devStackName(name);
			// `shop-dev` is the dev stack of `shop`: an app of that name could never be released
			if (name.endsWith("-dev") || images.exists(devName))
				throw new NeoError(
					"CONFLICT",
					`${name} would collide with the dev stack of an app: ${name.endsWith("-dev") ? "a name ending in -dev is the dev stack of another app" : `${devName} is an app or a project already`}. Pick another name.`,
				);
			if (images.exists(name))
				throw new NeoError(
					"CONFLICT",
					`An image project or app named ${name} already exists`,
				);
			for (const stack of [name, devName])
				if (stacks.store.byName(stack))
					throw new NeoError(
						"CONFLICT",
						`A stack named ${stack} already exists; pick another app name`,
					);

			const root = deps.appsRoot();
			const folder =
				root === null || resolve(root) === resolve(images.imagesRoot)
					? null
					: join(root, name);
			// the folder is on this machine's own disk (a share may have been mounted over it since the setting was saved)
			await deps.assertLocalFolder?.(root === null ? images.imagesRoot : root);
			await images.create(name, { template, folder });
			const project = requireApp(name);
			const appFolder = folderOfRow(project);
			const made = { dev: false };
			let ticks: Ticks;
			try {
				await copyTemplate(template as TemplateId, appFolder);
				// a set that cannot be versioned is no reason to refuse the app; `app_undo` then lists nothing
				await snapshot(name, `created from ${template}`);
				ticks = await makeDevStack(name, appFolder, made, dataPlace);
			} catch (error) {
				const left = await rollback(name, made.dev);
				if (left && error instanceof NeoError)
					throw new NeoError(error.code, `${error.message} ${left}`);
				throw error;
			}
			audit(actor, "app.create", name);
			// the app exists from here on: a deploy that fails leaves it for the owner (or a retry of stack_deploy)
			try {
				await deployAndWait(devName, ticks, `created from ${template}`);
			} catch (error) {
				throw new NeoError(
					"INVALID",
					`The app ${name} was created, but its dev stack did not start: ${error instanceof Error ? error.message : "unknown error"}\nDeploy ${devName} again with stack_deploy once that is fixed.`,
				);
			}
			service.touch(name);
			return {
				preview: await addressOrFail(devName),
				rules: TEMPLATE_RULES,
			};
		},

		async release({ name, message, actor }) {
			const loadedBack = await service.ensureLocal(name);
			const project = requireApp(name);
			service.touch(name);
			const number = images.store.nextNumber(project.id);
			const label = message?.trim() ? message.trim() : `release ${number}`;
			// the files as they are released; a set that cannot be versioned does not stop the release
			await snapshot(name, label);
			const queued = await images.build(name);
			const built = await waitForBuild(project, queued.number);
			if (built.state !== "succeeded")
				throw new NeoError(
					"INVALID",
					`The build #${built.number} of ${name} ${built.state === "failed" ? "failed" : `ended as ${built.state}`}: ${built.error ?? "no reason given"}\n${logTail(built.jobId)}`.trim(),
				);

			if (!stacks.store.byName(name)) {
				await stacks.create({
					opId: randomUUID(),
					name,
					source: { kind: "inline" },
					compose: prodCompose(name),
					tags: ["app"],
					description: `The app ${name}`,
					env: [],
					internal: null,
					publicHostname: null,
					deploy: false,
					// the place chosen for the app is the one of its dev stack
					dataPlace: dataPlaceOf(devStackName(name)),
				} as CreateStackInput);
				await deps.publishing.addInternal({
					name,
					label: name,
					service: "app",
					port: PROD_PORT,
					access: { kind: "any" },
					auth: "neo",
				});
			}
			// a stack of that name that is not this app's prod stack is not ours to deploy
			const prodText = (await stacks.composeGet(name)).text;
			if (!prodText.includes(APP_LABEL) || !prodText.includes(`"${name}"`))
				throw new NeoError(
					"CONFLICT",
					`A stack named ${name} exists that is not the prod stack of this app`,
				);
			// the owner may have edited it: what it asks for is read again, and only neo's own labels are acknowledged
			const ticks = ticksFor(
				okFlags(name, await stacks.validate({ name, text: prodText })),
				prodStackFlags(),
			);
			await deployAndWait(name, ticks, label);
			await waitHealthy(name);
			audit(actor, "app.release", name);
			service.touch(name);
			return {
				address: await addressOrFail(name),
				build: built.number,
				...(loadedBack ? { loadedBack } : {}),
			};
		},

		async undo({ name, snapshot: target }) {
			const loadedBack = await service.ensureLocal(name);
			const project = requireApp(name);
			service.touch(name);
			const list = await listSnapshots(project);
			const note = loadedBack ? { loadedBack } : {};
			if (target === undefined) return { snapshots: list, ...note };
			const chosen = list.find((s) => s.id === target);
			if (!chosen)
				throw new NeoError(
					"NOT_FOUND",
					`${name} has no snapshot ${target}; the ones it has are ${list.map((s) => s.id).join(", ") || "none"}`,
				);
			const commit = (await files.list(project.id, SNAPSHOT_PREFIX)).find(
				(s) => s.ref === `${SNAPSHOT_PREFIX}${chosen.id}`,
			)?.commit;
			if (!commit)
				throw new NeoError("NOT_FOUND", `The snapshot ${target} is gone`);
			// the current files are saved first, so an undo can be undone
			const before = await snapshot(name, `before undo to ${chosen.id}`);
			if (before.id === null)
				throw new NeoError(
					"INVALID",
					`The files of ${name} were not changed: the current files could not be saved first (${before.note ?? "unknown reason"})`,
				);
			await files.restore({
				id: project.id,
				dir: folderOfRow(project),
				rev: chosen.id,
				targetCommit: commit,
				currentExclude: [...APP_SNAPSHOT_EXCLUDES],
			});
			return { restored: chosen.label, ...note };
		},

		snapshot,

		async devContainerOf(name) {
			const found = (await containersOf()).find(
				(c) =>
					c.labels[APP_LABEL] === name &&
					c.labels[APP_ROLE_LABEL] === "dev" &&
					c.project === devStackName(name),
			);
			return found?.id ?? null;
		},

		isApp(name) {
			return images.store.byName(name)?.appTemplate != null;
		},

		appOfDevName(ref) {
			const m = /^(.+)-dev-dev-1$/.exec(ref);
			const app = m?.[1];
			// an app whose dev container failed the proof last time is asked about like any other container
			return app !== undefined && service.isApp(app) && !distrust.has(app)
				? app
				: null;
		},

		isDevContainer: proveDev,

		async exec({
			container,
			argv,
			workdir,
			timeoutSec,
			judgedAsDev,
			box,
			beforeRun,
		}) {
			// an app's dev container is on this server only: a call classed by that name never looks at another box
			const elsewhere = judgedAsDev ? null : await onAnotherBox(container, box);
			if (elsewhere) {
				const away = elsewhere.driver;
				beforeRun?.({
					container: elsewhere.found.name,
					app: null,
					box: elsewhere.name,
				});
				const fresh = await away
					.container(elsewhere.found.id)
					.catch(() => null);
				const warning = fresh
					? await reachesHostOf(away, fresh).catch(() => null)
					: null;
				const result = await away.exec({
					container: elsewhere.found.id,
					argv,
					...(workdir !== undefined ? { workdir } : {}),
					timeoutMs: timeoutSec * 1000,
					maxBytes: EXEC_MAX_BYTES,
				});
				return {
					result,
					container: elsewhere.found.name,
					app: null,
					box: elsewhere.name,
					loadedBack: null,
					started: false,
					warning,
				};
			}
			// An offloaded app has no dev container to find: its name says whose it would be, and that app comes back first.
			const guess = service.appOfDevName(container);
			const loadedBack = guess ? await service.ensureLocal(guess) : null;
			const find = async () =>
				(await containersOf()).find((c) => isNamed(c, container));
			let found = await find();
			if (!found)
				throw new NeoError("NOT_FOUND", `There is no container ${container}.`);
			const dev = await proveDev(found.id);
			// the call was classed on the name alone; the container itself decides whether that class holds
			if (judgedAsDev && !dev) {
				const why = guess ? distrust.get(guess) : undefined;
				throw new NeoError(
					"FORBIDDEN",
					`${container} is named like the dev container of an app, but it is not what neod made${why ? ` (${why})` : ""}, so the call was not run. Repeat it: it is then asked about like any other container.`,
				);
			}
			// a dev container addressed by its id gets the same fence as one addressed by its name
			if (dev && dev.app !== guess) await service.ensureLocal(dev.app);
			beforeRun?.({ container: found.name, app: dev?.app ?? null });
			// any other container: a label when it can reach the host (information only; the caller needs the host terminal for all)
			let warning: string | null = null;
			if (!dev) {
				const fresh = await docker.container(found.id).catch(() => null);
				warning = fresh
					? await reachesHostOf(docker, fresh).catch(() => null)
					: null;
			}
			let started = false;
			if (dev) {
				service.touch(dev.app);
				if (found.state !== "running") {
					const action = await stacks.action({
						name: devStackName(dev.app),
						action: "up",
						opId: randomUUID(),
					});
					await jobs.ended(action.jobId);
					started = true;
					const deadline =
						Date.now() + (deps.startWaitMs ?? DEFAULT_START_WAIT_MS);
					for (;;) {
						found = await find();
						if (found?.state === "running") break;
						if (!found || Date.now() > deadline)
							throw new NeoError(
								"UNAVAILABLE",
								`The dev container of ${dev.app} did not start within ${Math.round((deps.startWaitMs ?? DEFAULT_START_WAIT_MS) / 1000)} s. Look at the stack ${devStackName(dev.app)}.`,
							);
						await sleep(pollMs);
					}
					// `up` may have made a new container: it is proved again before anything runs in it
					if (!(await proveDev(found.id)))
						throw new NeoError(
							"FORBIDDEN",
							`The dev container of ${dev.app} was started but it is not what neod made (${distrust.get(dev.app) ?? "unknown reason"}), so the call was not run.`,
						);
				}
			}
			const result = await docker.exec({
				container: found.id,
				argv,
				...(workdir !== undefined ? { workdir } : {}),
				timeoutMs: timeoutSec * 1000,
				maxBytes: EXEC_MAX_BYTES,
			});
			return {
				result,
				container: found.name,
				app: dev?.app ?? null,
				loadedBack,
				started,
				warning,
			};
		},
	};
	return service;
}
