import { NeoError, NormalisedAbsolutePath } from "@neo/shared";
import type { VmDriver } from "../ports.js";
import { domainRef } from "./domains.js";
import type { Virsh } from "./virsh.js";

type ConsoleMethods = Pick<VmDriver, "consoleSocket" | "screenshot">;

/**
 * The unix socket of a machine's VNC server from `virsh domdisplay` (L10): `vnc+unix:///var/lib/libvirt/qemu/domain-3-x/vnc.sock`.
 * libvirt picks a new path at every start, so it is read each time and never cached. The path comes from libvirt and
 * from nowhere else; it is still checked to be one absolute, normalised file path before anything connects to it.
 */
export function parseDomdisplay(output: string): string {
	const line =
		output
			.split("\n")
			.map((l) => l.trim())
			.find((l) => l.startsWith("vnc+unix://")) ?? "";
	const raw = line.slice("vnc+unix://".length);
	let path: string;
	try {
		path = decodeURIComponent(raw);
	} catch {
		path = "";
	}
	if (!path || !NormalisedAbsolutePath.safeParse(path).success || path === "/")
		throw new NeoError(
			"UNAVAILABLE",
			"The machine has no console on a unix socket",
		);
	return path;
}

export function createConsole(virsh: Virsh): ConsoleMethods {
	return {
		async consoleSocket(name) {
			const ref = await domainRef(virsh, name);
			const result = await virsh.raw(["domdisplay", "--domain", ref]);
			// A machine that is not running has no display: libvirt says so, and that is "not running", not a failure.
			if (result.code !== 0) {
				if (
					/not running|is not active|domain is not running/i.test(result.stderr)
				)
					throw new NeoError("CONFLICT", `${name} is not running`);
				if (/failed to get domain|not found/i.test(result.stderr))
					throw new NeoError("NOT_FOUND", `The machine ${name} does not exist`);
				throw new NeoError("UNAVAILABLE", "The console could not be opened");
			}
			return parseDomdisplay(result.stdout);
		},

		async screenshot(name, file, opts) {
			// A file name that starts with `/` can never be read as an option.
			if (!NormalisedAbsolutePath.safeParse(file).success || file === "/")
				throw new NeoError(
					"INVALID",
					"The file must be an absolute, normalised path",
				);
			const ref = await domainRef(virsh, name);
			const signal = opts?.signal;
			if (signal?.aborted) throw signal.reason ?? new Error("aborted");
			let result: Awaited<ReturnType<Virsh["raw"]>>;
			try {
				result = await virsh.raw(
					["screenshot", "--domain", ref, "--file", file],
					{ timeoutMs: 30_000, signal },
				);
			} catch (error) {
				// A cancelled capture is the abort, with its reason, not "virsh was cancelled".
				if (signal?.aborted) throw signal.reason ?? new Error("aborted");
				throw error;
			}
			if (result.code !== 0) {
				if (/not running|is not active/i.test(result.stderr))
					throw new NeoError("CONFLICT", `${name} is not running`);
				throw new NeoError("UNAVAILABLE", "The screen could not be captured");
			}
		},
	};
}
