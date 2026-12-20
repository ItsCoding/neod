import { constants } from "node:fs";
import {
	chmod,
	type FileHandle,
	link,
	lstat,
	mkdir,
	open,
	symlink,
} from "node:fs/promises";
import { join } from "node:path";
import { NeoError } from "@neo/shared";
import {
	RELEASE_LIMITS,
	type TarEntry,
	type TarLimits,
	type TarSink,
	walkTarGz,
} from "./tar.js";

/**
 * Unpacks a release into `dest` (an empty directory the caller made). Every entry passed `walkTarGz`'s checks; on top of
 * them, nothing is created through a link (`O_NOFOLLOW`, `O_EXCL`, each parent checked to be a real directory), modes
 * are normalised (directories 0755, files 0755 when the header says executable and 0644 otherwise; no setuid, setgid,
 * sticky or write bits for others) and the owner is whoever runs this (the helper: root). The archive's own owners and
 * times are ignored.
 */
export async function extractTarGz(
	source: NodeJS.ReadableStream,
	dest: string,
	limits: TarLimits = RELEASE_LIMITS,
): Promise<{ entries: number; unpackedBytes: number }> {
	const made = new Set<string>();

	/** Makes the folders above `rel` (and checks that each one is a real directory, not a link). */
	async function parents(rel: string): Promise<void> {
		const parts = rel.split("/").slice(0, -1);
		for (let i = 1; i <= parts.length; i += 1) {
			const sub = parts.slice(0, i).join("/");
			if (made.has(sub)) continue;
			const at = join(dest, sub);
			let fresh = true;
			try {
				await mkdir(at, { mode: 0o755 });
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
				fresh = false;
			}
			const info = await lstat(at);
			if (!info.isDirectory()) throw refuse(`${sub} is not a folder`);
			if (fresh) await chmod(at, 0o755);
			made.add(sub);
		}
	}

	const refuse = (message: string): NeoError =>
		new NeoError("INVALID", `The release could not be unpacked: ${message}`);

	return walkTarGz(
		source,
		async (entry: TarEntry): Promise<TarSink | null> => {
			await parents(entry.path);
			const at = join(dest, entry.path);
			if (entry.kind === "dir") {
				if (!made.has(entry.path)) {
					try {
						await mkdir(at, { mode: 0o755 });
					} catch (error) {
						if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
					}
					if (!(await lstat(at)).isDirectory())
						throw refuse(`${entry.path} is not a folder`);
					await chmod(at, 0o755);
					made.add(entry.path);
				}
				return null;
			}
			if (entry.kind === "symlink") {
				await symlink(entry.target ?? "", at);
				return null;
			}
			if (entry.kind === "hardlink") {
				await link(join(dest, entry.target ?? ""), at);
				return null;
			}
			const mode = entry.mode & 0o111 ? 0o755 : 0o644;
			const handle: FileHandle = await open(
				at,
				constants.O_WRONLY |
					constants.O_CREAT |
					constants.O_EXCL |
					constants.O_NOFOLLOW,
				mode,
			);
			// The process umask may have narrowed the mode; the release wants these exact ones.
			await handle.chmod(mode);
			return {
				write: async (chunk) => {
					let done = 0;
					while (done < chunk.length) {
						const { bytesWritten } = await handle.write(
							chunk,
							done,
							chunk.length - done,
						);
						done += bytesWritten;
					}
				},
				end: async () => {
					await handle.close();
				},
				abort: async () => {
					await handle.close().catch(() => {});
				},
			};
		},
		limits,
	);
}
