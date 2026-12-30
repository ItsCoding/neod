import { realpath } from "node:fs/promises";
import { join } from "node:path";
import { PassThrough, Readable, Transform, type Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import {
	IsoName,
	isNasPool,
	isVmDiskPool,
	NeoError,
	NormalisedAbsolutePath,
	PoolName,
	slotOfPool,
	vmFileAt,
	vmPoolDir,
	vmVolumeRef,
} from "@neo/shared";
import { XMLParser } from "fast-xml-parser";
import { spawnStream } from "../exec.js";
import type { PoolInfo, SpawnStream, VmDriver, VolumeInfo } from "../ports.js";
import { keptOnLayer, onBackupLayer } from "./backup-layer.js";
import { type Domains, domainRef } from "./domains.js";
import { virshError } from "./errors.js";
import { parseDomainXml, poolDir, poolOf as poolOfPath } from "./parse.js";
import { copyOut, type ImagePlaces, imageFiles } from "./plain-image.js";
import { VIRSH_URI, type Virsh } from "./virsh.js";
import { escapeXml } from "./xml/escape.js";

const MAX_BYTES = 2 ** 50;
/** Characters a NAS folder name may not contain: they belong to XML, shells and quoting. */
const NAS_PATH_REFUSED = /[<>&"'`$\\]/;
const LIST_CONCURRENCY = 4;
/** Hours-long operations: uploads and clones of big images. */
const LONG_MS = 6 * 3_600_000;

type StorageMethods = Pick<
	VmDriver,
	| "pools"
	| "setNasPools"
	| "setDiskPool"
	| "volumes"
	| "createVolume"
	| "deleteVolume"
	| "resizeVolume"
	| "cloneVolume"
	| "convertVolume"
	| "uploadVolume"
	| "downloadVolume"
	| "readVolume"
	| "writeVolume"
	| "deleteMachine"
>;

export interface ImageLook {
	/**
	 * Refuses (INVALID) an image that is a link or lies below one, before libvirt or QEMU opens it as root or for a machine. Answers which
	 * file it is, or null for one that is not there or cannot be looked at in the library, whose folder only root can write to: libvirt says
	 * what is wrong with that.
	 */
	lookAtImage(image: {
		pool: PoolName;
		volume: string;
	}): Promise<string | null>;
	/** The same look, which also throws whatever kept it from telling. */
	seeImage(image: { pool: PoolName; volume: string }): Promise<string | null>;
}

function invalid(message: string): never {
	throw new NeoError("INVALID", message);
}

export function poolOf(pool: string): PoolName {
	const parsed = PoolName.safeParse(pool);
	if (!parsed.success) invalid(`Unknown storage pool: ${pool}`);
	return parsed.data;
}

/** Volume names in neo's pools follow the image name rules: no `/`, no leading `.` or `-`, no spaces. */
export function volumeOf(name: string): string {
	if (!IsoName.safeParse(name).success)
		invalid(`Invalid volume name: ${name.slice(0, 60)}`);
	return name;
}

function bytesOf(value: number): number {
	if (!Number.isSafeInteger(value) || value < 1 || value > MAX_BYTES)
		invalid("Invalid size");
	return value;
}

/** A file on the host for `vol-upload` and `vol-download`: absolute and normalised, never `/` itself. */
function hostFile(file: string): string {
	if (file === "/" || !NormalisedAbsolutePath.safeParse(file).success)
		invalid("The file must be an absolute, normalised path");
	return file;
}

const number = (text: string | undefined): number => {
	const n = Number(text);
	return Number.isFinite(n) ? n : 0;
};

/** `Capacity:       67108864 bytes` or without the unit. */
function infoField(output: string, field: string): number {
	return number(new RegExp(`^${field}:\\s+(\\d+)`, "m").exec(output)?.[1]);
}

const xml = new XMLParser({ ignoreAttributes: false, parseTagValue: false });

interface VolDump {
	volume?: {
		name?: string;
		capacity?: { "#text"?: string } | string;
		physical?: { "#text"?: string } | string;
		allocation?: { "#text"?: string } | string;
		target?: {
			path?: string;
			format?: { "@_type"?: string };
			timestamps?: { mtime?: string };
		};
	};
}

const textOf = (node: unknown): string | undefined =>
	typeof node === "string"
		? node
		: ((node as { "#text"?: string } | undefined)?.["#text"] ?? undefined);

/** `vol-list` prints `Name  Path` rows under a dashed header; names that break the image name rules are skipped. */
export function parseVolumeNames(output: string): string[] {
	const names: string[] = [];
	for (const line of output.split("\n")) {
		const match = /^\s*(\S+)\s+\/\S/.exec(line);
		if (match?.[1] && IsoName.safeParse(match[1]).success) names.push(match[1]);
	}
	return names;
}

export function parseVolumeXml(output: string): VolumeInfo {
	const dump = xml.parse(output) as VolDump;
	const v = dump.volume;
	if (!v?.name)
		throw new NeoError("INTERNAL", "libvirt returned an unreadable volume");
	const mtime = number(v.target?.timestamps?.mtime);
	return {
		name: v.name,
		path: v.target?.path ?? "",
		format: v.target?.format?.["@_type"] ?? "raw",
		capacityBytes: number(textOf(v.capacity)),
		allocationBytes: number(textOf(v.allocation)),
		mtime: mtime > 0 ? Math.round(mtime * 1000) : null,
	};
}

async function mapLimited<T, R>(
	items: T[],
	limit: number,
	fn: (item: T) => Promise<R>,
): Promise<R[]> {
	const out = new Array<R>(items.length);
	let next = 0;
	const worker = async () => {
		for (;;) {
			const i = next++;
			if (i >= items.length) return;
			out[i] = await fn(items[i] as T);
		}
	};
	await Promise.all(
		Array.from({ length: Math.min(limit, items.length) }, worker),
	);
	return out;
}

/** The base a snapshot or revert overlay is named after: the volume name without its extension. */
const baseOf = (volume: string): string => volume.replace(/\.[^.]*$/, "");
const escapeRe = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export function createStorage(
	virsh: Virsh,
	domains: Domains,
	spawn: SpawnStream = spawnStream,
	{ files = imageFiles, libraryDir = poolDir("neo-iso") }: ImagePlaces = {},
): StorageMethods & ImageLook {
	/** The folder of a pool of images, or null for a pool of machine disks (libvirt and neod write those, nobody else). */
	async function imageFolder(pool: PoolName): Promise<string | null> {
		if (pool === "neo-iso") {
			// Only root can make the library's folder, or one above it, a link (to a larger disk, say): that is where the library is then.
			return realpath(libraryDir).catch(() => libraryDir);
		}
		if (!isNasPool(pool)) return null;
		const dump = xml.parse(
			await virsh.run(["pool-dumpxml", "--pool", pool]),
		) as { pool?: { target?: { path?: string } } };
		const path = dump.pool?.target?.path;
		if (!path) throw new NeoError("INTERNAL", `The pool ${pool} has no folder`);
		return path;
	}

	const nasFolder = async (pool: PoolName): Promise<string> =>
		(await imageFolder(pool)) as string;

	async function seeImage(
		pool: PoolName,
		name: string,
	): Promise<string | null> {
		const dir = await imageFolder(pool);
		return dir === null ? null : files.look(dir, name);
	}

	async function lookAt(pool: PoolName, name: string): Promise<string | null> {
		const dir = await imageFolder(pool);
		if (dir === null) return null;
		try {
			return await files.look(dir, name);
		} catch (error) {
			if (error instanceof NeoError && error.code !== "INVALID") {
				if (error.code === "NOT_FOUND" || !isNasPool(pool)) return null;
			}
			throw error;
		}
	}

	async function volumeNames(
		pool: PoolName,
		refresh = true,
	): Promise<string[]> {
		if (refresh) await virsh.run(["pool-refresh", "--pool", pool]);
		return parseVolumeNames(await virsh.run(["vol-list", "--pool", pool]));
	}

	/**
	 * What libvirt takes a volume for right now. A directory pool keeps no format of its own: libvirt looks at the first bytes of the
	 * file (`vol-dumpxml` makes it look again), and its volume operations (`vol-clone`, `vol-create-from`, `vol-resize`) then run with
	 * what it saw. `fileBytes` is the size of the file.
	 */
	async function seenAs(
		pool: PoolName,
		volume: string,
	): Promise<{ format: string; fileBytes: number }> {
		const v = (
			xml.parse(
				await virsh.run(["vol-dumpxml", "--pool", pool, "--vol", volume]),
			) as VolDump
		).volume;
		return {
			format: v?.target?.format?.["@_type"] ?? "unknown",
			fileBytes: number(textOf(v?.physical)),
		};
	}

	/**
	 * How an operation may treat a volume whose format neod knows (`declared`: the `driver type` of the disk that uses it, or what the
	 * caller made it as). The content never decides: a guest writes the content of its raw disk, and the first bytes of a QED, VMDK,
	 * qcow or qcow2 image name other files, which libvirt's operations (root) would read or change. libvirt's own operation runs only
	 * when libvirt takes the volume for what it is declared to be ("libvirt"); a raw volume that looks like something else is handled
	 * as bytes ("bytes"); a volume declared qcow2 that libvirt does not take for qcow2 is refused.
	 */
	async function routeOf(
		pool: PoolName,
		volume: string,
		declared: "qcow2" | "raw",
	): Promise<{ route: "libvirt" | "bytes"; fileBytes: number }> {
		if (declared !== "qcow2" && declared !== "raw")
			invalid("Unknown disk format");
		const seen = await seenAs(pool, volume);
		if (seen.format === declared)
			return { route: "libvirt", fileBytes: seen.fileBytes };
		if (declared === "raw")
			return { route: "bytes", fileBytes: seen.fileBytes };
		return invalid(`The disk ${volume} is not a qcow2 image`);
	}

	/** A copy of a volume, byte for byte, into a new raw volume: nothing reads the content as an image. */
	async function copyBytes(
		src: PoolName,
		srcVolume: string,
		dst: PoolName,
		dstVolume: string,
	): Promise<void> {
		const read = await self.readVolume(src, srcVolume);
		try {
			await self.createVolume(dst, dstVolume, read.bytes, "raw");
		} catch (error) {
			read.stream.destroy();
			throw error;
		}
		try {
			await self.writeVolume(dst, dstVolume, read.bytes, read.stream);
		} catch (error) {
			read.stream.destroy();
			await self.deleteVolume(dst, dstVolume).catch(() => {});
			throw error;
		}
	}

	/**
	 * A raw volume grown to `bytes` without anything reading its content as an image: one zero byte is written at the new end, and the
	 * file system keeps the gap before it as a hole (what `vol-resize` does for a raw file, a larger file of zeros).
	 */
	async function growRaw(
		pool: PoolName,
		volume: string,
		bytes: number,
		fileBytes: number,
	): Promise<void> {
		if (fileBytes <= 0)
			throw new NeoError(
				"UNAVAILABLE",
				"libvirt does not say how large the volume file is",
			);
		if (bytes <= fileBytes)
			invalid(`The new size must be larger than ${fileBytes} bytes`);
		await upload(pool, volume, 1, Readable.from([Buffer.alloc(1)]), {
			offset: bytes - 1,
		});
	}

	/** `vol-upload` of `bytes` bytes from `source` into the file of a volume, at `offset` (and nothing cut off after them) when given. */
	async function upload(
		p: PoolName,
		volume: string,
		bytes: number,
		source: Readable,
		opts?: { signal?: AbortSignal; offset?: number },
	): Promise<void> {
		const offset = opts?.offset ?? 0;
		// `/dev/stdin` of a child is a socket for Node (see exec.ts): `cat` makes it a pipe
		const child = spawn(
			"sh",
			[
				"-c",
				'cat | "$@"',
				"sh",
				"virsh",
				"-c",
				VIRSH_URI,
				"vol-upload",
				"--pool",
				p,
				"--vol",
				volume,
				"--file",
				"/dev/stdin",
				// a part of the file only
				...(opts?.offset !== undefined
					? ["--offset", String(offset), "--length", String(bytes)]
					: []),
			],
			{ stderr: true, stdin: true },
		);
		let errText = "";
		child.stderr?.on("data", (chunk: Buffer | string) => {
			if (errText.length < 4096) errText += chunk.toString();
		});
		const exited = new Promise<number | null>((resolve) =>
			child.onExit(resolve),
		);
		const stop = (): void => {
			child.kill();
			source.destroy(opts?.signal?.reason);
		};
		opts?.signal?.addEventListener("abort", stop, { once: true });
		let seen = 0;
		const counter = new Transform({
			transform(chunk: Buffer, _encoding, done) {
				seen += chunk.length;
				if (seen > bytes)
					done(new NeoError("INVALID", "The source gave more bytes than said"));
				else done(null, chunk);
			},
		});
		try {
			const stdin = child.stdin;
			if (!stdin) throw new NeoError("INTERNAL", "virsh has no input");
			await pipeline(source, counter, stdin as Writable);
			const code = await exited;
			opts?.signal?.throwIfAborted();
			if (seen !== bytes) invalid("The source gave fewer bytes than said");
			if (code !== 0) throw virshError(errText);
		} catch (error) {
			child.kill();
			if (opts?.signal?.aborted) throw opts.signal.reason ?? error;
			throw error;
		} finally {
			opts?.signal?.removeEventListener("abort", stop);
		}
	}

	async function volumeInfo(pool: PoolName, volume: string) {
		const out = await virsh.run([
			"vol-info",
			"--pool",
			pool,
			"--vol",
			volume,
			"--bytes",
		]);
		return {
			capacity: infoField(out, "Capacity"),
			allocation: infoField(out, "Allocation"),
		};
	}

	/**
	 * How many bytes `vol-download` delivers: the size of the file (`physical`), for a raw volume its capacity. An empty file is 0 bytes:
	 * libvirt 11 then prints no `physical` and says capacity 0 and allocation 0 (seen on the dev target; `vol-dumpxml` looks at the file
	 * again, and any file with content has a `physical`). Nothing to read, rather than an error that would stop every look at the chains
	 * of the box (review m-K).
	 */
	async function volumeFileBytes(
		pool: PoolName,
		volume: string,
	): Promise<number> {
		const dump = xml.parse(
			await virsh.run(["vol-dumpxml", "--pool", pool, "--vol", volume]),
		) as VolDump;
		const v = dump.volume;
		const physical = number(textOf(v?.physical));
		if (physical > 0) return physical;
		const capacityText = textOf(v?.capacity)?.trim();
		const capacity = number(capacityText);
		if (v?.target?.format?.["@_type"] === "raw" && capacity > 0)
			return capacity;
		if (
			v?.physical === undefined &&
			capacityText === "0" &&
			textOf(v?.allocation)?.trim() === "0"
		)
			return 0;
		throw new NeoError(
			"UNAVAILABLE",
			"libvirt does not say how large the volume file is",
		);
	}

	/** Every volume that some domain's definition (saved or running) still points at: machine disks by `vmVolumeRef`. */
	async function referenced(
		except: string,
	): Promise<{ vms: Set<string>; iso: Set<string> }> {
		const vms = new Set<string>();
		const iso = new Set<string>();
		// the parser has told the pool of every file that lies in one
		const add = (pool: PoolName | null, volume: string | null) => {
			if (!pool || !volume) return;
			if (pool === "neo-iso") iso.add(volume);
			else if (isVmDiskPool(pool)) vms.add(vmVolumeRef(pool, volume));
		};
		const list = await virsh.run(["list", "--all", "--uuid", "--name"]);
		for (const line of list.split("\n")) {
			const m = /^([0-9a-f-]{36}) (.+)$/i.exec(line.trimEnd());
			if (!m?.[1] || m[2] === except) continue;
			for (const inactive of [true, false]) {
				const raw = await virsh.raw([
					"dumpxml",
					"--domain",
					m[1],
					...(inactive ? ["--inactive"] : []),
				]);
				if (raw.code !== 0) continue;
				const parsed = parseDomainXml(raw.stdout);
				for (const d of parsed.disks) {
					add(d.pool, d.volume);
					for (const file of d.backing) {
						const at = vmFileAt(file);
						if (at) add(at.pool, at.volume);
					}
				}
				for (const c of parsed.cdroms) {
					add(c.image?.pool ?? null, c.image?.volume ?? null);
					const at = c.path ? poolOfPath(c.path) : null;
					if (at) add(at.pool, at.volume);
				}
			}
		}
		return { vms, iso };
	}

	const self: StorageMethods & ImageLook = {
		async pools(opts) {
			const rows = (await virsh.run(["pool-list", "--all"]))
				.split("\n")
				.map((line) =>
					/^\s*(neo-vms|neo-iso|neo-disk[1-8]|neo-nas(?:-[0-9a-f]{8})?)\s+(\S+)/.exec(
						line,
					),
				);
			const names = rows
				.filter((m): m is RegExpExecArray => m !== null)
				.map((m) => ({
					name: m[1] as PoolName,
					active: m[2] === "active",
				}));
			const infos: PoolInfo[] = [];
			for (const { name, active } of names) {
				// An inactive pool cannot be refreshed. NAS folders are not refreshed: a hung mount would stall every check.
				// A data disk may have gone: libvirt then stops its pool, and the others are answered all the same.
				if (opts?.refresh && active && slotOfPool(name))
					await virsh.raw(["pool-refresh", "--pool", name]);
				else if (opts?.refresh && active && !isNasPool(name))
					await virsh.run(["pool-refresh", "--pool", name]);
				const info = await virsh.run(["pool-info", "--pool", name, "--bytes"]);
				let path: string = isNasPool(name) ? "" : poolDir(name);
				if (isNasPool(name)) {
					const dump = xml.parse(
						await virsh.run(["pool-dumpxml", "--pool", name]),
					) as { pool?: { target?: { path?: string } } };
					path = dump.pool?.target?.path ?? "";
				}
				infos.push({
					name,
					path,
					active: /^State:\s+running/m.test(info),
					capacityBytes: infoField(info, "Capacity"),
					allocationBytes: infoField(info, "Allocation"),
					availableBytes: infoField(info, "Available"),
				});
			}
			return infos;
		},

		lookAtImage: ({ pool, volume }) => lookAt(poolOf(pool), volumeOf(volume)),
		seeImage: ({ pool, volume }) => seeImage(poolOf(pool), volumeOf(volume)),

		async setNasPools(dirs) {
			// Everything is checked before anything changes.
			const wanted = new Map<string, string>();
			for (const { pool, path } of dirs) {
				if (!isNasPool(pool)) invalid(`Not a NAS pool: ${pool}`);
				const parsed = NormalisedAbsolutePath.safeParse(path);
				if (!parsed.success || NAS_PATH_REFUSED.test(path))
					invalid("The NAS path must be an absolute, normalised path");
				if (wanted.has(pool)) invalid(`The NAS pool ${pool} is listed twice`);
				wanted.set(pool, path);
			}
			const present = (await virsh.run(["pool-list", "--all"]))
				.split("\n")
				.map((line) => /^\s*(neo-nas(?:-[0-9a-f]{8})?)\s+(\S+)/.exec(line))
				.filter((m): m is RegExpExecArray => m !== null);
			const targetOf = async (pool: string): Promise<string | null> => {
				const dump = xml.parse(
					await virsh.run(["pool-dumpxml", "--pool", pool]),
				) as { pool?: { target?: { path?: string } } };
				return dump.pool?.target?.path ?? null;
			};
			const remove = async (pool: string, state: string | undefined) => {
				// An inactive pool cannot be destroyed; undefining it is enough. Files are never touched.
				if (state === "active")
					await virsh.run(["pool-destroy", "--pool", pool]);
				await virsh.run(["pool-undefine", "--pool", pool]);
			};
			const kept = new Set<string>();
			for (const [, pool, state] of present) {
				if (!pool) continue;
				const path = wanted.get(pool);
				if (path !== undefined && (await targetOf(pool)) === path) {
					kept.add(pool);
					// Wanted and unchanged: make sure it runs, but never disturb a running pool.
					if (state !== "active")
						await virsh.raw(["pool-start", "--pool", pool]);
				} else {
					await remove(pool, state);
				}
			}
			for (const [pool, path] of wanted) {
				if (kept.has(pool)) continue;
				await virsh.run([
					"pool-define-as",
					"--name",
					pool,
					"--type",
					"dir",
					"--target",
					path,
				]);
				try {
					await virsh.run(["pool-autostart", "--pool", pool]);
					await virsh.run(["pool-start", "--pool", pool]);
				} catch (error) {
					// No half-made pool: the owner fixes the folder and tries again.
					await virsh.raw(["pool-undefine", "--pool", pool]);
					throw error;
				}
			}
		},

		async setDiskPool(pool, on) {
			if (!slotOfPool(pool)) invalid(`Not the pool of a data disk: ${pool}`);
			const dir = poolDir(pool);
			const info = await virsh.raw(["pool-info", "--pool", pool]);
			const active = /^State:\s+running/m.test(info.stdout);
			if (!on) {
				if (info.code === 0 && active)
					await virsh.run(["pool-destroy", "--pool", pool]);
				return;
			}
			if (info.code !== 0) {
				await virsh.run([
					"pool-define-as",
					"--name",
					pool,
					"--type",
					"dir",
					"--target",
					dir,
				]);
			} else {
				const dump = xml.parse(
					await virsh.run(["pool-dumpxml", "--pool", pool]),
				) as { pool?: { target?: { path?: string } } };
				if (dump.pool?.target?.path !== dir)
					throw new NeoError(
						"CONFLICT",
						`The storage pool ${pool} was made by something else`,
					);
				if (/^Autostart:\s+yes/m.test(info.stdout))
					await virsh.run(["pool-autostart", "--pool", pool, "--disable"]);
			}
			if (!active) await virsh.run(["pool-start", "--pool", pool]);
		},

		async volumes(pool, opts) {
			const p = poolOf(pool);
			const names = await volumeNames(
				p,
				!isNasPool(p) || opts?.refresh === true,
			);
			const dir = names.length > 0 ? await imageFolder(p) : null;
			const found = await mapLimited(names, LIST_CONCURRENCY, async (name) => {
				// A link stays in the list, so its owner learns why it is not used; what it points to is not opened.
				if (dir !== null && (await files.isLink(dir, name)))
					return {
						name,
						path: join(dir, name),
						format: "raw",
						capacityBytes: 0,
						allocationBytes: 0,
						mtime: null,
					};
				try {
					return parseVolumeXml(
						await virsh.run(["vol-dumpxml", "--pool", p, "--vol", name]),
					);
				} catch (error) {
					// Deleted between the list and the read.
					if (error instanceof NeoError && error.code === "NOT_FOUND")
						return null;
					throw error;
				}
			});
			return found.filter((v): v is VolumeInfo => v !== null);
		},

		async createVolume(pool, name, capacityBytes, format, opts) {
			const p = poolOf(pool);
			const volume = volumeOf(name);
			const bytes = bytesOf(capacityBytes);
			if (format !== "qcow2" && format !== "raw")
				invalid("Unknown disk format");
			await virsh.run(
				[
					"vol-create-as",
					"--pool",
					p,
					"--name",
					volume,
					"--capacity",
					`${bytes}b`,
					"--format",
					format,
					// A raw volume that is filled in pieces takes only what is written.
					...(opts?.sparse && format === "raw" ? ["--allocation", "0b"] : []),
					// No --prealloc-metadata: on libvirt 11 it allocates the whole capacity (a 20 GiB disk takes 20 GiB at once).
				],
				{ timeoutMs: LONG_MS },
			);
		},

		async deleteVolume(pool, name) {
			await virsh.run([
				"vol-delete",
				"--pool",
				poolOf(pool),
				"--vol",
				volumeOf(name),
			]);
		},

		async resizeVolume(pool, name, capacityBytes, format) {
			const p = poolOf(pool);
			const volume = volumeOf(name);
			const bytes = bytesOf(capacityBytes);
			const seen = await routeOf(p, volume, format);
			if (seen.route === "bytes")
				return await growRaw(p, volume, bytes, seen.fileBytes);
			// L6: only ever larger, absolute, never --shrink or --delta.
			const { capacity } = await volumeInfo(p, volume);
			if (bytes <= capacity)
				invalid(`The new size must be larger than ${capacity} bytes`);
			await virsh.run(
				["vol-resize", "--pool", p, "--vol", volume, "--capacity", `${bytes}b`],
				{ timeoutMs: LONG_MS },
			);
		},

		async cloneVolume(pool, from, to, format) {
			const p = poolOf(pool);
			const source = volumeOf(from);
			const target = volumeOf(to);
			await lookAt(p, source);
			if ((await routeOf(p, source, format)).route === "bytes")
				return await copyBytes(p, source, p, target);
			await virsh.run(
				["vol-clone", "--pool", p, "--vol", source, "--newname", target],
				{ timeoutMs: LONG_MS },
			);
		},

		async convertVolume(from, to) {
			const src = poolOf(from.pool);
			const srcVolume = volumeOf(from.volume);
			const dst = poolOf(to.pool);
			const dstVolume = volumeOf(to.volume);
			if (to.format !== "qcow2" && to.format !== "raw")
				invalid("Unknown disk format");
			await lookAt(src, srcVolume);
			if ((await routeOf(src, srcVolume, from.format)).route === "bytes") {
				if (to.format !== "raw")
					invalid(
						`The disk ${srcVolume} cannot be converted to qcow2 here: its first bytes look like another image format (a guest can write that into a raw disk). It can be copied as raw.`,
					);
				return await copyBytes(src, srcVolume, dst, dstVolume);
			}
			const body = `<volume><name>${escapeXml(dstVolume)}</name><target><format type='${escapeXml(to.format)}'/></target></volume>`;
			await virsh.run(
				[
					"vol-create-from",
					"--pool",
					dst,
					"--file",
					"/dev/stdin",
					"--inputpool",
					src,
					"--vol",
					srcVolume,
				],
				{ input: body, timeoutMs: LONG_MS },
			);
		},

		async uploadVolume(pool, name, file) {
			const p = poolOf(pool);
			const volume = volumeOf(name);
			const path = hostFile(file);
			await virsh.run(
				[
					"vol-upload",
					"--pool",
					p,
					"--vol",
					volume,
					"--file",
					path,
					"--sparse",
				],
				{ timeoutMs: LONG_MS },
			);
		},

		async downloadVolume(pool, name, file) {
			const p = poolOf(pool);
			const volume = volumeOf(name);
			const path = hostFile(file);
			if (isNasPool(p)) {
				const { handle } = await files.open(await nasFolder(p), volume);
				try {
					await copyOut(handle, path);
				} finally {
					await handle.close();
				}
				return;
			}
			await lookAt(p, volume);
			await virsh.run(
				[
					"vol-download",
					"--pool",
					p,
					"--vol",
					volume,
					"--file",
					path,
					"--sparse",
				],
				{ timeoutMs: LONG_MS },
			);
		},

		async readVolume(pool, name, opts) {
			const p = poolOf(pool);
			const volume = volumeOf(name);
			opts?.signal?.throwIfAborted();
			if (isNasPool(p)) {
				const { handle, bytes } = await files.open(await nasFolder(p), volume);
				// exactly as many bytes as said, also when the file grows meanwhile
				const stream =
					bytes === 0
						? Readable.from([])
						: handle.createReadStream({
								start: 0,
								end: bytes - 1,
								signal: opts?.signal,
							});
				if (bytes === 0) await handle.close();
				return { bytes, stream };
			}
			await lookAt(p, volume);
			const bytes = await volumeFileBytes(p, volume);
			opts?.signal?.throwIfAborted();
			// `/dev/stdout` of a child is a socket for Node, and virsh cannot open that: a real pipe (`cat`) stands between them. virsh also
			// prints a newline of its own on its standard output when it was told `/dev/stdout`, so the data goes to file descriptor 3, which is
			// that pipe, and virsh's own output goes nowhere.
			// pipefail makes a failed virsh the exit status of the whole pipeline.
			const child = spawn(
				"bash",
				[
					"-c",
					'set -o pipefail; "$@" 3>&1 >/dev/null | cat',
					"bash",
					"virsh",
					"-c",
					VIRSH_URI,
					"vol-download",
					"--pool",
					p,
					"--vol",
					volume,
					"--file",
					"/dev/fd/3",
				],
				// a look that stops while virsh sends nothing ends virsh and `cat` with the shell
				{ stderr: true, group: true },
			);
			let errText = "";
			child.stderr?.on("data", (chunk: Buffer | string) => {
				if (errText.length < 4096) errText += chunk.toString();
			});
			const out = new PassThrough();
			let seen = 0;
			child.stdout.on("data", (chunk: Buffer | string) => {
				const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
				seen += buf.length;
				if (!out.write(buf)) {
					child.stdout.pause();
					out.once("drain", () => child.stdout.resume());
				}
			});
			// The count is checked when both the exit status and the end of the data are there: a reader that is slower than virsh
			// (backpressure pauses stdout) still has data in the pipe when the process has already ended.
			let status: number | null | undefined;
			let ended = false;
			const settle = (): void => {
				if (out.destroyed || status === undefined) return;
				if (status !== 0) out.destroy(virshError(errText));
				else if (!ended) return;
				else if (seen !== bytes)
					out.destroy(
						new NeoError(
							"INTERNAL",
							"libvirt gave another number of bytes than the volume has",
						),
					);
				else out.end();
			};
			child.stdout.once("end", () => {
				ended = true;
				setImmediate(settle);
			});
			child.onExit((code) => {
				status = code;
				setImmediate(settle);
			});
			// A reader that stops early (a look at a header) leaves nothing behind: the pipe is closed and the group killed.
			out.once("close", () => {
				(child.stdout as Readable).destroy();
				child.kill();
			});
			const stop = (): void => {
				out.destroy(opts?.signal?.reason);
			};
			opts?.signal?.addEventListener("abort", stop, { once: true });
			out.once("close", () => opts?.signal?.removeEventListener("abort", stop));
			return { bytes, stream: out };
		},

		async writeVolume(pool, name, bytes, source, opts) {
			const p = poolOf(pool);
			const volume = volumeOf(name);
			if (!Number.isSafeInteger(bytes) || bytes < 0 || bytes > MAX_BYTES)
				invalid("Invalid size");
			opts?.signal?.throwIfAborted();
			const info = await volumeInfo(p, volume);
			const format = parseVolumeXml(
				await virsh.run(["vol-dumpxml", "--pool", p, "--vol", volume]),
			).format;
			const offset = opts?.offset;
			if (
				offset !== undefined &&
				(!Number.isSafeInteger(offset) || offset < 0 || offset > MAX_BYTES)
			)
				invalid("Invalid offset");
			// a raw file is its capacity long; a qcow2 file grows as it is written
			if (format === "raw" && bytes + (offset ?? 0) > info.capacity)
				invalid("The data is larger than the volume");
			await upload(p, volume, bytes, source, {
				signal: opts?.signal,
				...(offset !== undefined ? { offset } : {}),
			});
		},

		async deleteMachine(name, opts) {
			const ref = await domainRef(virsh, name);
			// NOT_FOUND when missing.
			const { state } = await domains.state(name);
			if (opts.onlyOff && state !== "stopped")
				throw new NeoError(
					"CONFLICT",
					`${name} is not switched off, so it is not deleted`,
				);
			const inactive = parseDomainXml(
				await virsh.run(["dumpxml", "--domain", ref, "--inactive"]),
			);
			// a disk on the working layer of a backup holds what was written since only in that layer: kept alone, it would end at
			// the backup (and the layer would have no machine any more)
			if (!opts.deleteDisks) {
				const live =
					state === "stopped"
						? []
						: parseDomainXml(await virsh.run(["dumpxml", "--domain", ref]))
								.disks;
				if (onBackupLayer([...live, ...inactive.disks]))
					throw new NeoError("CONFLICT", keptOnLayer(name));
			}
			// its files on a data disk that is away could not go with it, and nothing would remember them
			if (opts.deleteDisks)
				for (const pool of new Set(inactive.disks.map((d) => d.pool)))
					if (slotOfPool(pool))
						await virsh.run(["pool-refresh", "--pool", pool as PoolName]);
			if (state !== "stopped") await virsh.run(["destroy", "--domain", ref]);
			// L5: the real delete takes the NVRAM, the vTPM, the snapshot metadata and a managed save with it.
			await virsh.run([
				"undefine",
				"--domain",
				ref,
				"--nvram",
				"--tpm",
				"--snapshots-metadata",
				"--checkpoints-metadata",
				"--managed-save",
			]);
			domains.invalidate(name);
			if (!opts.deleteDisks) return;

			const gone = new Set<string>();
			const tolerate = async (pool: PoolName, volume: string) => {
				if (gone.has(`${pool}/${volume}`)) return;
				try {
					await virsh.run(["vol-delete", "--pool", pool, "--vol", volume]);
					gone.add(`${pool}/${volume}`);
				} catch (error) {
					if (!(error instanceof NeoError && error.code === "NOT_FOUND"))
						throw error;
				}
			};
			const disks = inactive.disks.flatMap((d) =>
				isVmDiskPool(d.pool) && d.volume !== null
					? [{ pool: d.pool, volume: d.volume }]
					: [],
			);
			// Another domain may read the same volume (attached by hand with virsh, or the base of an overlay): it stays.
			const used = await referenced(inactive.name);
			// The memory files of external snapshots, `<machine>.<snapshot>.mem` (taking the metadata away leaves them).
			const memoryFiles = new RegExp(
				`^${escapeRe(inactive.name)}\\.[a-z0-9][a-z0-9._-]*\\.mem$`,
			);
			for (const pool of new Set(disks.map((d) => d.pool))) {
				// An external snapshot makes the machine's disk an overlay: the images it sits on are the machine's too (L9).
				// libvirt made the overlay of a revert itself, so the pool has to look at the directory again first.
				await virsh
					.run(["pool-refresh", "--pool", pool])
					.catch(() => undefined);
				const kept = (volume: string) =>
					used.vms.has(vmVolumeRef(pool, volume));
				const prefix = `${vmPoolDir(pool)}/`;
				const diskVolumes = disks
					.filter((d) => d.pool === pool)
					.map((d) => d.volume);
				for (const top of [...diskVolumes]) {
					let current = top;
					for (let depth = 0; depth < 32; depth++) {
						const xml = await virsh
							.run(["vol-dumpxml", "--pool", pool, "--vol", current])
							.catch(() => "");
						const path = /<backingStore>\s*<path>([^<]+)<\/path>/.exec(
							xml,
						)?.[1];
						if (!path?.startsWith(prefix)) break;
						const base = path.slice(prefix.length);
						if (base.includes("/") || diskVolumes.includes(base)) break;
						diskVolumes.push(base);
						current = base;
					}
				}
				for (const volume of diskVolumes)
					if (IsoName.safeParse(volume).success && !kept(volume))
						await tolerate(pool, volume);

				// Leftovers of external snapshots and reverts (L9): `<base>.<epoch>` and `<base>.<snapshot>.qcow2`, unless another
				// domain still uses them. CD overlays sit next to the ISO as `<iso base>.<epoch>`.
				const vmsOverlays = new RegExp(
					`^(?:${diskVolumes.map((v) => escapeRe(baseOf(v))).join("|")})\\.(?:\\d{10}|[a-z0-9][a-z0-9._-]*\\.qcow2)$`,
				);
				for (const volume of await volumeNames(pool))
					if (
						(vmsOverlays.test(volume) || memoryFiles.test(volume)) &&
						!kept(volume)
					)
						await tolerate(pool, volume);
			}
			const isoBases = inactive.cdroms
				.filter((c) => c.image?.pool === "neo-iso")
				.map((c) => escapeRe(baseOf((c.image as { volume: string }).volume)));
			if (isoBases.length > 0) {
				const cdOverlays = new RegExp(`^(?:${isoBases.join("|")})\\.\\d{10}$`);
				for (const volume of await volumeNames("neo-iso"))
					if (cdOverlays.test(volume) && !used.iso.has(volume))
						await tolerate("neo-iso", volume);
			}
		},
	};
	return self;
}
