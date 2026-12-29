import { constants } from "node:fs";
import {
	type FileHandle,
	lstat,
	mkdir,
	open,
	readdir,
	rm,
	stat,
} from "node:fs/promises";
import { join } from "node:path";
import {
	AutoUpdateBundleCreateArgs,
	AutoUpdateBundlePruneArgs,
	type AutoUpdateBundleResult,
	BundleRunId,
	NeoError,
} from "@neo/shared";
import { FIXED, type RunChild, runChild } from "./limits.js";
import type { Handlers, OpsModule } from "./ops.js";

// The host bundle of auto-update (spec 3.5): the safety copy taken before a host update. It is /etc, the list of installed
// packages with their versions, and the apt sources, written as root into `/var/lib/neo-apt/auto-update/<runId>/` (0700). That
// folder is root's and outside neo's tree on purpose: a root writer must not write into a place neo can change, where a
// planted link could redirect it. The helper makes only the run's own directory (never the root), writes only the three
// files named here, and removes only directories whose names are uuids. neo gets back the directory and the package list.

const DPKG_FORMAT = "-f=${binary:Package}\\t${Version}\\t${Architecture}\\n";
const TAR_TIMEOUT_MS = 4 * 60_000;
const QUERY_TIMEOUT_MS = 60_000;
/** More than this many bundles at once is a loop or a full disk: the caller prunes first. */
const MAX_BUNDLES = 20;
const MAX_QUERY_BYTES = 16 * 1024 * 1024;

const NAME = /^[a-z0-9][a-z0-9+.-]{0,119}(:[a-z0-9]{1,16})?$/;
const VERSION = /^[A-Za-z0-9][A-Za-z0-9.+~:-]{0,99}$/;
const ARCH = /^[a-z0-9-]{1,20}$/;

export interface AutoUpdateDeps {
	run?: RunChild;
	/** The folder of the bundles (made by install stage 69: root, 0700). */
	root?: string;
	/** The tree whose `etc` is copied (`/`; tests use a folder). */
	etcRoot?: string;
	/** Who must own `root` (0; tests use the user of the test). */
	ownerUid?: number;
	maxBundles?: number;
}

export const defaultAutoUpdateDeps = (): AutoUpdateDeps => ({
	root: FIXED.autoUpdateDir,
});

const refuse = (what: string): NeoError => new NeoError("UNAVAILABLE", what);

export function createAutoUpdateModule(deps: AutoUpdateDeps): OpsModule & {
	ops: Pick<Handlers, "autoupdate.bundle.create" | "autoupdate.bundle.prune">;
} {
	const run = deps.run ?? runChild;
	const root = deps.root ?? FIXED.autoUpdateDir;
	const etcRoot = deps.etcRoot ?? "/";
	const ownerUid = deps.ownerUid ?? 0;
	const maxBundles = deps.maxBundles ?? MAX_BUNDLES;

	/** The folder must be the installer's: a real directory (not a link), owned by root, closed to everyone else. */
	async function checkRoot(): Promise<void> {
		let info: Awaited<ReturnType<typeof lstat>>;
		try {
			info = await lstat(root);
		} catch {
			throw refuse(
				"The bundle folder is missing (run the neod installer again)",
			);
		}
		if (
			!info.isDirectory() ||
			info.isSymbolicLink() ||
			info.uid !== ownerUid ||
			(info.mode & 0o077) !== 0
		)
			throw refuse(
				"The bundle folder is not a private folder of root (run the neod installer again)",
			);
	}

	const bundleNames = async (): Promise<string[]> =>
		(await readdir(root)).filter((name) => BundleRunId.safeParse(name).success);

	async function tar(file: string, members: string[]): Promise<void> {
		const out = await run({
			file: FIXED.tar,
			args: [
				"--create",
				"--gzip",
				"--one-file-system",
				"--file",
				file,
				"-C",
				etcRoot,
				...members,
			],
			timeoutMs: TAR_TIMEOUT_MS,
			maxOutputBytes: 64 * 1024,
			label: "tar",
		});
		// 1: a file changed while it was read (a log, a lease): the archive is good. 2 and more: it is not.
		if (out.code !== 0 && out.code !== 1)
			throw refuse("The copy of /etc could not be made");
		const info = await stat(file).catch(() => null);
		if (!info?.isFile() || info.size === 0)
			throw refuse("The copy of /etc could not be made");
	}

	async function installed(): Promise<{
		lines: string[];
		packages: AutoUpdateBundleResult["packages"];
	}> {
		const out = await run({
			file: FIXED.dpkgQuery,
			args: ["-W", DPKG_FORMAT],
			timeoutMs: QUERY_TIMEOUT_MS,
			maxOutputBytes: MAX_QUERY_BYTES,
			label: "dpkg-query",
		});
		if (out.code !== 0)
			throw refuse("The list of installed packages could not be read");
		const lines: string[] = [];
		const packages: AutoUpdateBundleResult["packages"] = [];
		for (const line of out.stdout.split("\n")) {
			const [name, version, arch] = line.split("\t");
			if (
				name === undefined ||
				version === undefined ||
				arch === undefined ||
				!NAME.test(name) ||
				!VERSION.test(version) ||
				!ARCH.test(arch)
			)
				continue;
			lines.push(`${name}\t${version}\t${arch}`);
			packages.push({ name, version });
		}
		if (packages.length === 0)
			throw refuse("The list of installed packages is empty");
		return { lines, packages };
	}

	/** A new file in the run's own (new) directory: never an existing file, never a link. */
	async function writeNew(path: string, text: string): Promise<void> {
		let handle: FileHandle | undefined;
		try {
			handle = await open(
				path,
				constants.O_WRONLY |
					constants.O_CREAT |
					constants.O_EXCL |
					constants.O_NOFOLLOW,
				0o600,
			);
			await handle.writeFile(text);
		} finally {
			await handle?.close().catch(() => {});
		}
	}

	return {
		unitNames: [],
		ops: {
			async "autoupdate.bundle.create"(args) {
				const parsed = AutoUpdateBundleCreateArgs.safeParse(args);
				if (!parsed.success) throw new NeoError("INVALID", "Not a run id");
				const dir = join(root, parsed.data.runId);
				await checkRoot();
				if ((await bundleNames()).length >= maxBundles)
					throw new NeoError(
						"CONFLICT",
						"There are too many bundles; remove old ones first",
					);
				try {
					await mkdir(dir, { mode: 0o700 });
				} catch (error) {
					if ((error as NodeJS.ErrnoException).code === "EEXIST")
						throw new NeoError("CONFLICT", "That bundle exists already");
					throw refuse("The bundle folder could not be made");
				}
				try {
					// Not the keys of the data disks: a copy of them would outlive the disk, and an older one unpacked over /etc would put
					// a key in place that opens nothing. Without /etc their recovery keys open them.
					await tar(join(dir, "etc.tar.gz"), [
						"--anchored",
						"--exclude=etc/neo/disk-keys",
						"etc",
					]);
					const sources: string[] = [];
					for (const member of [
						"etc/apt/sources.list",
						"etc/apt/sources.list.d",
					])
						if (await lstat(join(etcRoot, member)).catch(() => null))
							sources.push(member);
					if (sources.length > 0)
						await tar(join(dir, "apt-sources.tar.gz"), sources);
					const list = await installed();
					await writeNew(
						join(dir, "packages.tsv"),
						`${list.lines.join("\n")}\n`,
					);
					return { dir, packages: list.packages };
				} catch (error) {
					// Half a bundle is worse than none: nothing says which part is missing.
					await rm(dir, { recursive: true, force: true }).catch(() => {});
					if (error instanceof NeoError) throw error;
					throw refuse("The bundle could not be written");
				}
			},

			async "autoupdate.bundle.prune"(args) {
				const parsed = AutoUpdateBundlePruneArgs.safeParse(args);
				if (!parsed.success)
					throw new NeoError("INVALID", "Not a list of runs");
				await checkRoot();
				const keep = new Set(parsed.data.keep);
				let removed = 0;
				for (const name of await bundleNames()) {
					if (keep.has(name)) continue;
					const path = join(root, name);
					// A link named like a bundle is left alone, and `rm` does not follow links inside a directory.
					const info = await lstat(path).catch(() => null);
					if (!info?.isDirectory() || info.isSymbolicLink()) continue;
					await rm(path, { recursive: true, force: true });
					removed += 1;
				}
				return { removed };
			},
		},
	};
}
