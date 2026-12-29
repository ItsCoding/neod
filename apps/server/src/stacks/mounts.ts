import { existsSync } from "node:fs";
import { isAbsolute, join, normalize } from "node:path";
import type { DockerDriver } from "@neo/host";
import {
	type AddMountInput,
	DATA_DISKS_ROOT,
	type DataSlot,
	type DockerVolume,
	dataDiskBindProblem,
	dataDiskPath,
	MOUNT_ROOT,
	type MountView,
	NeoError,
	type RemoveMountInput,
	type StackStorage,
	type UpdateMountInput,
} from "@neo/shared";
import { and, eq } from "drizzle-orm";
import type { Db } from "../db/open.js";
import { stackMount } from "../db/schema.js";
import { firstSilent, mustAnswer } from "./answers.js";
import { isElsewhere } from "./boxes.js";
import { looseYaml } from "./compose-yaml.js";
import type { HomeBinds, HomeReport } from "./home-binds.js";
import { homeClass, plainPath } from "./home-path.js";
import { isInside } from "./layout.js";
import { isOnNas, type NasStorage, nasPathFor, subdirSegments } from "./nas.js";
import type { NeoMount } from "./override.js";
import { isRefusedPath, realPath } from "./risk.js";
import type { StackService } from "./service.js";
import {
	depKey,
	type StackStorageDep,
	type StorageGates,
} from "./storage-gate.js";
import type { StackRow, StackStore } from "./store.js";

// 3.18: the mounts the owner adds to a stack in the panel (`stack_mount`), the NAS shares a stack depends on, and who
// uses a share. The generated override (3.7) turns the rows into mounts on the next deploy; NAS folders are written with
// `create_host_path: false` there, so a share that is not mounted can never be replaced by an empty local directory.

const BIND_ROOTS = ["/srv", "/mnt", "/media"];
const REFUSED_TARGETS = ["/proc", "/sys", "/dev"];
const VOLUME_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
export const NAS_TOKEN = /\/mnt\/neo\/[^\s"'`:,}\]#]+/g;
/** A path on a data disk anywhere in a text. */
const DISK_TOKEN = /\/srv\/disks\/[^\s"'`:,}\]#]+/g;

/** `$$`, `$NAME` and `${NAME}`, with `${NAME:-default}` and its kin. */
const VARIABLE =
	/\$(?:(\$)|([A-Za-z_]\w*)|\{([A-Za-z_]\w*)(?:(:?[-?+])([^}]*))?\})/g;

/** The text with the stack's plain variables filled in, as far as Compose's simple forms go. */
const filled = (text: string, env: Record<string, string>): string =>
	text.replace(
		VARIABLE,
		(all, dollar, bare, braced, how: string | undefined, other: string) => {
			if (dollar) return all;
			const value = env[bare ?? braced];
			if (how?.endsWith("-"))
				return (how === "-" ? value !== undefined : value)
					? (value ?? "")
					: other;
			return value ?? all;
		},
	);

/** The names of the volumes a compose file or a resolved model declares (`name`, else the key). */
function volumeNamesOf(text: string | null): string[] {
	const volumes = text
		? (looseYaml(text)?.doc as { volumes?: unknown } | null)?.volumes
		: null;
	if (typeof volumes !== "object" || volumes === null) return [];
	return Object.entries(volumes).map(([key, value]) => {
		const name = (value as { name?: unknown } | null)?.name;
		return typeof name === "string" ? name : key;
	});
}

/**
 * The services and their mounts as the panel mounts are judged against. An addition or a change (`acting`) throws where
 * the services are not known: that is not "no such service".
 */
export function composeViewOf(
	stacks: Pick<StackService, "get" | "knownServices">,
): MountsDeps["composeView"] {
	return async (name, acting) => {
		const services = acting
			? await stacks.knownServices(name)
			: (await stacks.get(name))?.services;
		return services
			? {
					services: services.map((s) => s.name),
					mounts: services.flatMap((s) => s.mounts),
				}
			: null;
	};
}

/** The mounts of a stack, as the deploy job and the override builder read them. */
export function readNeoMounts(db: Db, stackId: string): NeoMount[] {
	return db
		.select()
		.from(stackMount)
		.where(eq(stackMount.stackId, stackId))
		.all()
		.map((r) => ({
			service: r.service,
			kind: r.kind as NeoMount["kind"],
			source: r.source,
			target: r.target,
			readOnly: r.readOnly,
		}));
}

/** The panel mounts of a stack that name a host folder (bind and NAS), as the nesting rules read them. */
export function panelMountsOf(
	db: Db,
	stackId: string,
): { service: string; source: string; readOnly: boolean }[] {
	return readNeoMounts(db, stackId)
		.filter((m) => m.kind === "bind" || m.kind === "nas")
		.map((m) => ({
			service: m.service,
			source: m.source,
			readOnly: m.readOnly,
		}));
}

/**
 * G1-5 I-14: the deploy's second look at a panel mount, as `add` looked at it. Adding checked the folder as written and
 * after its links; from then on a container with a writable parent can replace the folder with a link. A source that is
 * a link now (or lies below one), or has become a refused path, stops the deploy.
 */
export function panelSourceProblem(source: string): string | null {
	const written = normalize(source);
	const real = realPath(written);
	if (isRefusedPath(written) || isRefusedPath(real)) {
		const onDisk = dataDiskBindProblem(written) ?? dataDiskBindProblem(real);
		return `the panel mount ${source} cannot be mounted any more${onDisk ? `. ${onDisk}` : ""}`;
	}
	if (real !== written)
		return `the panel mount ${source} now points to ${real}; remove it, and add ${real} instead if that is the folder you mean`;
	return null;
}

/**
 * The deploy job's look at a panel mount that may be in the login user's home folder. The job cannot see /home, so it goes by
 * the server's look (`home`, made by `HomeBinds`): `null` when the source is not in a home folder (the other checks judge it),
 * "ok" when the server allowed it, else why not. A source in a home folder that nobody looked at is refused, and so is any
 * path in /home when no home folder is known at all.
 */
export function panelHomeVerdict(
	source: string,
	home: HomeReport | null | undefined,
): string | null {
	const written = plainPath(source);
	if (!home)
		return written === "/home" || written.startsWith("/home/")
			? `the panel mount ${source} is in a home folder, which cannot be looked at now (the file helper does not answer); try again when it is back, or remove the mount`
			: null;
	if (homeClass(home.folder, written) === null) return null;
	const verdict = home.verdicts[written];
	if (!verdict)
		return `the panel mount ${source} is in your home folder and was not looked at; deploy again from the panel`;
	if (verdict.problem !== null)
		return `the panel mount ${source} cannot be mounted: ${verdict.problem}`;
	return "ok";
}

/** The share a `/mnt/neo/<share>/...` source belongs to. */
const shareOfPath = (path: string): string | null =>
	path.startsWith(`${MOUNT_ROOT}/`)
		? (path.slice(MOUNT_ROOT.length + 1).split("/")[0] ?? null)
		: null;

/**
 * The deploy job's second look (the server already refused a share that is not mounted): an error text when a NAS mount
 * of the stack points at a share the job was told is not mounted, else null.
 */
export function nasMountError(
	mounts: NeoMount[],
	shares: { name: string; mounted: boolean; readOnly?: boolean }[],
): string | null {
	for (const m of mounts) {
		if (m.kind !== "nas") continue;
		const name = shareOfPath(m.source);
		const share = shares.find((s) => s.name === name);
		if (!share)
			return `nas-down: ${name ?? m.source} is not a NAS share Docker may use`;
		if (!share.mounted)
			return `nas-down: ${share.name} is not mounted; the stack starts when it is back`;
		// NG: a stored whole-share mount is judged again here, so a share that became read-write since it was added
		// (or a mount that is not read-only) stops being mountable
		if (
			m.source === `${MOUNT_ROOT}/${share.name}` &&
			!(share.readOnly && m.readOnly)
		)
			return `nas-path: the whole share ${share.name} can only be mounted read-only from a read-only share; remove this mount or mount a folder inside the share`;
	}
	return null;
}

export interface MountsDeps {
	db: Db;
	store: StackStore;
	docker: DockerDriver;
	storage: NasStorage;
	/** The stack's volumes and the mounts and services its compose file declares (3.9 volumes, 3.3 analysis). */
	volumes: () => Promise<DockerVolume[]>;
	composeView: (
		name: string,
		/** A mount is added or changed: throws where the services are not known. */
		acting?: boolean,
	) => Promise<{ services: string[]; mounts: MountView[] } | null>;
	composeText: (row: StackRow) => Promise<string | null>;
	overrideText: (row: StackRow) => string | null;
	/** The model of the deploy that runs, as Compose resolved it; null before the first one. */
	modelText?: (row: StackRow) => string | null;
	/** Where neod has put the stack's data and would put what `composeText` brings: folders on data disks (`data/placing.ts`). */
	dataPaths?: (row: StackRow, composeText: string) => string[];
	/** The projects root (`/srv/stacks`): no panel source may lie inside it. */
	projectsRoot?: string;
	/** A folder below the login user's home folder may be a source, looked at through the file helper (never by `realPath`). */
	homeBinds?: HomeBinds;
}

/** The paths a stack mentions, with the compose file in its own folder apart. */
interface PathsByKind {
	named: string[];
	folder: string | null;
}

const flat = ({ named, folder }: PathsByKind): string[] =>
	folder === null || named.includes(folder) ? named : [...named, folder];

/** A bind source as it is stored, and whether it lies in the login user's home folder (judged by `HomeBinds`, not on disk). */
interface BindSource {
	source: string;
	home: boolean;
}

export class StackMounts {
	constructor(private readonly d: MountsDeps) {}

	private row(name: string): StackRow {
		const row = this.d.store.byName(name);
		if (!row)
			throw new NeoError("NOT_FOUND", `The stack ${name} does not exist`);
		return row;
	}

	async list(name: string): Promise<StackStorage> {
		const row = this.row(name);
		const shares = await this.d.storage.list();
		const mountedOf = (mount: string) =>
			shares.find((s) => s.spec.name === mount)?.status.state === "mounted";
		const view = await this.d.composeView(name);
		const all = await this.d.volumes().catch(() => []);
		const volumes = all.filter((v) => v.stack === name);
		const stored = readNeoMounts(this.d.db, row.id);
		// neo cannot see a folder in the home: the file helper says whether it is there
		const inHome = new Map<string, boolean>();
		const folder = (await this.d.homeBinds?.folder()) ?? null;
		for (const m of stored)
			if (m.kind === "bind" && folder !== null && homeClass(folder, m.source)) {
				const verdict = await this.d.homeBinds?.verdict(folder, m.source);
				inHome.set(m.source, verdict?.problem === null && verdict.exists);
			}
		// a folder whose share does not answer is not looked at: whether it is there is then not known
		const silent = new Set<string>();
		for (const m of stored)
			if (
				m.kind === "bind" &&
				!inHome.has(m.source) &&
				(await firstSilent([m.source])) !== null
			)
				silent.add(m.source);
		const added: MountView[] = stored.map((m) => {
			const nasMount =
				m.kind === "nas"
					? shareOfPath(m.source)
					: m.kind === "nfs-volume"
						? (all.find((v) => v.name === m.source)?.nfs?.mount ?? null)
						: null;
			return {
				kind: m.kind,
				source: m.source,
				target: m.target,
				readOnly: m.readOnly,
				origin: "neo" as const,
				exists:
					m.kind === "bind"
						? (inHome.get(m.source) ??
							(silent.has(m.source) ? null : existsSync(realPath(m.source))))
						: m.kind === "nas"
							? mountedOf(nasMount ?? "")
							: null,
				nas: nasMount
					? { mount: nasMount, mounted: mountedOf(nasMount) }
					: null,
				service: m.service,
			};
		});
		return { volumes, mounts: [...(view?.mounts ?? []), ...added] };
	}

	/** Where a panel mount may sit in the container, in normal form. */
	private target(written: string): string {
		const target = normalize(written);
		if (
			!isAbsolute(target) ||
			target === "/" ||
			/[\0\n\r]/.test(written) ||
			REFUSED_TARGETS.some((t) => target === t || target.startsWith(`${t}/`))
		)
			throw new NeoError("INVALID", "That mount target is not allowed");
		return target;
	}

	/**
	 * One mount per container path and service, counting the compose file and the other folders added in neo. `edited`
	 * is the target of the row being changed, which does not count against itself.
	 */
	private checkFree(
		stackId: string,
		view: { mounts: MountView[] } | null,
		service: string,
		target: string,
		edited?: string,
	): void {
		// `/data/` and `/data` are the same place in the container
		const bare = (path: string) => path.replace(/(.)\/+$/, "$1");
		const same = (path: string) => bare(path) === bare(target);
		if (view?.mounts.some((m) => m.service === service && same(m.target)))
			throw new NeoError(
				"CONFLICT",
				`${target} is already mounted by the compose file`,
			);
		if (
			readNeoMounts(this.d.db, stackId).some(
				(m) => m.service === service && m.target !== edited && same(m.target),
			)
		)
			throw new NeoError(
				"CONFLICT",
				`${target} is already mounted on ${service}`,
			);
	}

	/** The host folder of a bind mount as it is stored, or why it cannot be one. */
	private async bindSource(written: string): Promise<BindSource> {
		if (!isAbsolute(written) || /[\0\n\r]/.test(written))
			throw new NeoError("INVALID", "A folder must be an absolute path");
		// judged as written (after `..`) and after symlinks: a link in /srv to /etc is not a folder of /srv
		// G1-7 m-23: without a trailing `/`, which `realPath` would not have
		const source = plainPath(written);
		// (before `realPath` below, which would wait for a share that is gone and hold up neod)
		await mustAnswer([source]);
		// A folder in the login user's home: neo cannot see /home, so it is looked at through the file helper, never by
		// `realPath`. The folders below /srv, /mnt and /media keep their own rules.
		const home = await this.homeSource(source);
		if (home) return { source, home: true };
		const below = (path: string) =>
			BIND_ROOTS.some((r) => path === r || path.startsWith(`${r}/`));
		if (!below(source) || !below(realPath(source)))
			throw new NeoError(
				"INVALID",
				"A folder must be below /srv, /mnt or /media",
			);
		if (source.startsWith(`${MOUNT_ROOT}/`) || source === MOUNT_ROOT)
			throw new NeoError(
				"INVALID",
				"A folder of a NAS share is added as a NAS folder",
			);
		if (isRefusedPath(source) || isRefusedPath(realPath(source)))
			throw new NeoError(
				"INVALID",
				dataDiskBindProblem(source) ??
					dataDiskBindProblem(realPath(source)) ??
					"That folder cannot be mounted",
			);
		// G1-6: a project folder is a writer nobody judges here (a git checkout, a container with a writable bind)
		const projects = this.d.projectsRoot;
		if (
			projects &&
			(isInside(projects, source) || isInside(projects, realPath(source)))
		)
			throw new NeoError(
				"INVALID",
				"A folder inside a stack's project folder is mounted by the compose file, not added here",
			);
		return { source, home: false };
	}

	/**
	 * True when `source` is a folder of the login user's home that may be bound; throws when it is in a home folder and may
	 * not be (the home itself, a dot folder, a link on the way, another user's home). False for any other path, and when there
	 * is no home folder to judge by (then /home stays outside the allowed roots, as before).
	 */
	private async homeSource(source: string): Promise<boolean> {
		const binds = this.d.homeBinds;
		const folder = binds ? await binds.folder() : null;
		if (!binds || folder === null || homeClass(folder, source) === null)
			return false;
		const verdict = await binds.verdict(folder, source);
		if (!verdict || verdict.problem !== null)
			throw new NeoError(
				"INVALID",
				`That folder cannot be mounted: ${verdict?.problem ?? "it is not in your home folder"}`,
			);
		if (isRefusedPath(source))
			throw new NeoError("INVALID", "That folder cannot be mounted");
		return true;
	}

	/**
	 * G1-6 m-14: every deploy refuses a panel source that is or lies below a link (`panelSourceProblem`), so it is
	 * refused here as well, with the folder to add instead.
	 */
	private refuseLink(source: string): void {
		const real = realPath(source);
		if (real !== source)
			throw new NeoError(
				"INVALID",
				`${source} is or lies below a link to ${real}; add ${real} instead`,
			);
	}

	async add(input: AddMountInput): Promise<void> {
		const row = this.row(input.name);
		const view = await this.d.composeView(input.name, true);
		if (view && !view.services.includes(input.service))
			throw new NeoError(
				"INVALID",
				`The compose file has no service ${input.service}`,
			);
		const target = this.target(input.target);
		this.checkFree(row.id, view, input.service, target);
		let source = input.source;
		let readOnly = input.readOnly;
		let home = false;
		if (input.kind === "nas") {
			if (!source.startsWith(`${MOUNT_ROOT}/`))
				throw new NeoError("INVALID", `A NAS folder is below ${MOUNT_ROOT}`);
			const [mount = "", ...rest] = source
				.slice(MOUNT_ROOT.length + 1)
				.split("/");
			subdirSegments(rest.join("/"), { allowRoot: true });
			// (a share that is mounted and silent would hold up the looks below, and neod with them)
			await mustAnswer([source]);
			source = await nasPathFor(
				{ mount, subdir: rest.join("/"), readOnly: input.readOnly },
				this.d.storage,
			);
			const share = (await this.d.storage.list()).find(
				(s) => s.spec.name === mount,
			);
			readOnly ||= share?.spec.readOnly === true;
		} else if (input.kind === "bind") {
			({ source, home } = await this.bindSource(source));
		} else {
			if (!VOLUME_NAME.test(source))
				throw new NeoError("INVALID", "That volume name is not valid");
			if (input.kind === "nfs-volume") {
				const volume = (await this.d.volumes()).find((v) => v.name === source);
				if (!volume?.nfs)
					throw new NeoError("NOT_FOUND", "That is not a NAS volume of neod");
				const share = (await this.d.storage.list()).find(
					(s) => s.spec.name === volume.nfs?.mount,
				);
				if (!share?.purposes.includes("docker"))
					throw new NeoError("INVALID", "That share is not set up for Docker");
				readOnly ||= share.spec.readOnly;
			}
		}
		// a home folder was looked at link by link through the file helper; neo's own `realPath` cannot see it
		if ((input.kind === "bind" && !home) || input.kind === "nas")
			this.refuseLink(source);
		try {
			this.d.db
				.insert(stackMount)
				.values({
					stackId: row.id,
					service: input.service,
					target,
					kind: input.kind,
					source,
					readOnly,
				})
				.run();
		} catch {
			throw new NeoError(
				"CONFLICT",
				`${target} is already mounted on ${input.service}`,
			);
		}
	}

	/**
	 * Replaces a folder added in neo, with the checks of adding one. The service stays. A check that fails leaves the row
	 * as it was: the old one is deleted and the new one stored in one transaction.
	 */
	async update(input: UpdateMountInput): Promise<void> {
		const row = this.row(input.name);
		const edited = normalize(input.target);
		// with the same place in the service there is nothing to ask the compose file: a folder can be re-pointed while the
		// check is not complete (the one moved away from may be what does not answer)
		const moved = normalize(input.newTarget) !== edited;
		const view = await this.d.composeView(input.name, moved);
		const key = and(
			eq(stackMount.stackId, row.id),
			eq(stackMount.service, input.service),
			eq(stackMount.target, edited),
		);
		// The folder is looked at before the transaction (a folder in the home waits for the file helper); a refusal is
		// thrown below, where the checks of the row come first, as they did.
		let looked: BindSource | NeoError;
		try {
			looked = await this.bindSource(input.source);
		} catch (error) {
			if (!(error instanceof NeoError)) throw error;
			looked = error;
		}
		this.d.db.transaction((tx) => {
			const old = tx.select().from(stackMount).where(key).get();
			if (!old) throw new NeoError("NOT_FOUND", "No such mount on this stack");
			if (old.kind !== "bind")
				throw new NeoError(
					"INVALID",
					"Only folders added in neod can be edited",
				);
			const target = this.target(input.newTarget);
			this.checkFree(row.id, view, input.service, target, edited);
			if (looked instanceof NeoError) throw looked;
			const { source, home } = looked;
			if (!home) this.refuseLink(source);
			tx.delete(stackMount).where(key).run();
			tx.insert(stackMount)
				.values({ ...old, target, source, readOnly: input.readOnly })
				.run();
		});
	}

	/** A deleted stack's mounts go with it. */
	forget(stackId: string): void {
		this.d.db.delete(stackMount).where(eq(stackMount.stackId, stackId)).run();
	}

	async remove(input: RemoveMountInput): Promise<void> {
		const row = this.row(input.name);
		const target = normalize(input.target);
		const gone = this.d.db
			.delete(stackMount)
			.where(
				and(
					eq(stackMount.stackId, row.id),
					eq(stackMount.service, input.service),
					eq(stackMount.target, target),
				),
			)
			.run();
		if (gone.changes === 0)
			throw new NeoError("NOT_FOUND", "No such mount on this stack");
	}

	/**
	 * Every host path of what runs of the stack that may be on a NAS share or a data disk: the model of the last deploy
	 * that worked and its override, and `/mnt/neo/<share>/` for each NFS volume it mounts. A saved compose file and a
	 * mount that is not deployed yet do not count. Text only: a path that is mentioned counts, which is the safe side.
	 */
	async pathsOf(row: StackRow): Promise<string[]> {
		return flat(await this.running(row));
	}

	/** `pathsOf` for what a deploy of `composeText` would mount: that text and the folders added in the panel. */
	async nextPathsOf(
		row: StackRow,
		next: { composeText: string | null; env: Record<string, string> },
	): Promise<string[]> {
		return flat(await this.next(row, next));
	}

	/** What the running stack waits for on `gates`. A share that only the stack's own folder names just has to be mounted. */
	async depsOf(row: StackRow, gates: StorageGates): Promise<StackStorageDep[]> {
		return this.depsOn(await this.running(row), gates);
	}

	/** `depsOf` for what a deploy would mount. */
	async nextDepsOf(
		row: StackRow,
		gates: StorageGates,
		next: { composeText: string | null; env: Record<string, string> },
	): Promise<StackStorageDep[]> {
		return this.depsOn(await this.next(row, next), gates);
	}

	private depsOn(
		{ named, folder }: PathsByKind,
		gates: StorageGates,
	): StackStorageDep[] {
		const deps = gates.depsOf(named);
		if (folder === null) return deps;
		const have = new Set(deps.map(depKey));
		for (const dep of gates.depsOf([folder]))
			if (!have.has(depKey(dep)))
				deps.push(dep.kind === "nas" ? { ...dep, folderOnly: true } : dep);
		return deps;
	}

	/** The paths of what runs. */
	private async running(row: StackRow): Promise<PathsByKind> {
		const override = this.d.overrideText(row);
		// the model has every source resolved, also one the file names through a variable
		let model = this.d.modelText?.(row) ?? null;
		const texts = [override];
		if (model === null) {
			// no resolved model: the text of the revision that was deployed, and of a stack neod never deployed the file
			model =
				row.deployedRev === null
					? await this.d.composeText(row).catch(() => null)
					: (this.d.store.revision(row.id, row.deployedRev)?.composeText ??
						null);
		}
		texts.push(model);
		const mounted = new Set([
			...volumeNamesOf(model),
			...volumeNamesOf(override),
		]);
		const volumes = await this.d.volumes().catch(() => []);
		const nfs = volumes
			.filter((v) => v.nfs && (v.stack === row.name || mounted.has(v.name)))
			.map((v) => `${MOUNT_ROOT}/${v.nfs?.mount}/`);
		return this.pathsIn(row, texts, nfs);
	}

	/** The paths of what a deploy would mount. */
	private async next(
		row: StackRow,
		next: { composeText: string | null; env: Record<string, string> },
	): Promise<PathsByKind> {
		const text = next.composeText;
		const texts = text === null ? [] : [filled(text, next.env)];
		const volumes = await this.d.volumes().catch(() => []);
		const found = text === null ? [] : (this.d.dataPaths?.(row, text) ?? []);
		const onShare = (mount: string | undefined) => {
			if (mount) found.push(`${MOUNT_ROOT}/${mount}/`);
		};
		for (const m of readNeoMounts(this.d.db, row.id)) {
			if (m.kind === "bind" || m.kind === "nas") found.push(m.source);
			if (m.kind === "nfs-volume")
				onShare(volumes.find((v) => v.name === m.source)?.nfs?.mount);
		}
		// volumes of the project that live on a share (a compose file may name a volume the owner made in Docker > Volumes)
		for (const v of volumes) if (v.stack === row.name) onShare(v.nfs?.mount);
		return this.pathsIn(row, texts, found);
	}

	/** The paths the texts mention, `more`, and the stack's own folder apart. */
	private pathsIn(
		row: StackRow,
		texts: (string | null)[],
		more: string[],
	): PathsByKind {
		const found = new Set<string>();
		for (const text of texts) {
			for (const m of text?.match(NAS_TOKEN) ?? []) found.add(m);
			for (const m of text?.match(DISK_TOKEN) ?? []) found.add(m);
		}
		for (const path of more) found.add(path);
		// the stack's own folder, by name: its share is still one it uses while the compose file there cannot be read
		let folder: string | null = null;
		if (row.source.kind === "directory" && !isElsewhere(row)) {
			const file = join(row.source.path, row.source.composeFile);
			if (
				file.startsWith(`${MOUNT_ROOT}/`) ||
				file.startsWith(`${DATA_DISKS_ROOT}/`)
			)
				folder = file;
		}
		return { named: [...found], folder };
	}

	/**
	 * `stack <name>` for every stack with a folder on the data disk at `slot` that runs, or is meant to (`wanted`): the
	 * disk is not taken out of use under it.
	 */
	async usersOfDisk(
		slot: DataSlot,
		wanted: (stackId: string) => boolean,
	): Promise<string[]> {
		const root = dataDiskPath(slot);
		const running = await this.runningProjects();
		const out: string[] = [];
		for (const row of this.d.store.list()) {
			if (!running.has(row.name) && !wanted(row.id)) continue;
			const paths = await this.pathsOf(row);
			if (paths.some((p) => p === root || p.startsWith(`${root}/`)))
				out.push(`stack ${row.name}`);
		}
		return out;
	}

	/** The projects with a running container. */
	private async runningProjects(): Promise<Set<string>> {
		return new Set(
			(await this.d.docker.containers({ all: false }).catch(() => []))
				.map((c) => c.project)
				.filter((p): p is string => p !== null),
		);
	}

	/** `stack <name>` for every running stack that uses the share (2c's `inUse`, which blocks unmount and remove). */
	async usersOf(share: string): Promise<string[]> {
		const shares = await this.d.storage.list();
		const running = await this.runningProjects();
		const out: string[] = [];
		for (const row of this.d.store.list()) {
			if (!running.has(row.name)) continue;
			const paths = await this.pathsOf(row);
			if (paths.some((p) => isOnNas(p, shares)?.spec.name === share))
				out.push(`stack ${row.name}`);
		}
		return out;
	}
}
