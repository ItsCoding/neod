import { type ChildProcess, spawn } from "node:child_process";
import { ExportFormat, NeoError } from "@neo/shared";
import type { VmDriver } from "../ports.js";

/** What `convertImage` runs `qemu-img` with (a seam for tests). */
export type SpawnProcess = (
	file: string,
	args: string[],
) => Pick<ChildProcess, "stdout" | "stderr" | "kill" | "on">;

const SOURCE_FORMATS = new Set(["qcow2", "raw"]);

/** The `-O` and `-o` part of the command line for each export format. */
const OUTPUT: Record<ExportFormat, string[]> = {
	vhdx: ["-O", "vhdx", "-o", "subformat=dynamic"],
	vmdk: ["-O", "vmdk", "-o", "subformat=streamOptimized"],
	raw: ["-O", "raw"],
	"qcow2-compressed": ["-O", "qcow2", "-c"],
};

const isPath = (path: string): boolean =>
	path.startsWith("/") && !/[\0\n\r]/.test(path) && path.length <= 4096;

/**
 * `qemu-img convert -p -f <source format> -O ... [-o ...|-c] -- SRC DST`. The source format is always named (an
 * image whose format is guessed can be made to look like another one), and the paths are absolute and follow `--`.
 * Only for files neo owns (L13): the staging copy of a disk and the output next to it.
 */
export function convertArgs(
	src: string,
	dst: string,
	format: ExportFormat,
	sourceFormat: "qcow2" | "raw",
): string[] {
	if (!ExportFormat.safeParse(format).success)
		throw new NeoError("INVALID", "Unknown export format");
	if (!SOURCE_FORMATS.has(sourceFormat))
		throw new NeoError("INVALID", "Unknown source format");
	if (!isPath(src) || !isPath(dst))
		throw new NeoError("INVALID", "The image paths must be absolute paths");
	return [
		"convert",
		"-p",
		"-f",
		sourceFormat,
		...OUTPUT[format],
		"--",
		src,
		dst,
	];
}

/** The last `(12.34/100%)` of a piece of `qemu-img -p` output, or null. */
export function parseProgress(text: string): number | null {
	let found: number | null = null;
	for (const m of text.matchAll(/\((\d+(?:\.\d+)?)\/100%\)/g))
		found = Number(m[1]);
	return found;
}

/** The driver's `convertImage`: `qemu-img convert` with its progress reported while it runs. */
export function createConvertImage(
	spawnProcess: SpawnProcess = (file, args) =>
		spawn(file, args, { stdio: ["ignore", "pipe", "pipe"] }),
): VmDriver["convertImage"] {
	return (src, dst, format, onProgress, opts) =>
		new Promise<void>((resolve, reject) => {
			const args = convertArgs(src, dst, format, opts?.sourceFormat ?? "qcow2");
			if (opts?.signal?.aborted)
				return reject(new NeoError("CONFLICT", "The conversion was cancelled"));
			const child = spawnProcess("qemu-img", args);
			// A cancel ends qemu-img; the caller then removes the half-made output.
			const stop = () => child.kill("SIGTERM");
			opts?.signal?.addEventListener("abort", stop, { once: true });
			let pending = "";
			let lastSent: number | null = null;
			let errors = "";
			child.stdout?.on("data", (chunk: Buffer | string) => {
				// qemu-img rewrites one line with carriage returns; a figure can arrive in two pieces.
				pending = (pending + String(chunk)).slice(-200);
				const percent = parseProgress(pending);
				if (percent !== null && percent !== lastSent) {
					lastSent = percent;
					onProgress?.(percent);
					pending = pending.slice(pending.lastIndexOf(")") + 1);
				}
			});
			child.stderr?.on("data", (chunk: Buffer | string) => {
				errors = (errors + String(chunk)).slice(-2000);
			});
			child.on("error", (error: Error) =>
				reject(
					new NeoError("INTERNAL", `qemu-img could not run: ${error.message}`),
				),
			);
			child.on("close", (code: number | null) => {
				opts?.signal?.removeEventListener("abort", stop);
				if (opts?.signal?.aborted)
					return reject(
						new NeoError("CONFLICT", "The conversion was cancelled"),
					);
				if (code === 0) return resolve();
				const message =
					errors.trim().split("\n").at(-1) ?? `qemu-img exited with ${code}`;
				reject(new NeoError("INTERNAL", message));
			});
		});
}
