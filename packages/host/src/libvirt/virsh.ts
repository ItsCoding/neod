import { DomainName, NeoError } from "@neo/shared";
import type { HostExec } from "../ports.js";
import { virshError } from "./errors.js";

export interface VirshOptions {
	input?: string;
	timeoutMs?: number;
	/** Ends the call (the child is killed); `HostExec` honours it. */
	signal?: AbortSignal;
}

export interface Virsh {
	/** Runs `virsh -c qemu:///system <args>`; a non-zero exit throws `virshError(stderr)`. Returns stdout. */
	run(args: string[], opts?: VirshOptions): Promise<string>;
	/** Like `run`, but a non-zero exit is a result. */
	raw(
		args: string[],
		opts?: VirshOptions,
	): Promise<{ code: number; stdout: string; stderr: string }>;
}

/** L1: always the system connection (the default for a non-root user is qemu:///session). */
export const VIRSH_URI = "qemu:///system";

export function createVirsh(exec: HostExec): Virsh {
	const raw: Virsh["raw"] = (args, opts) =>
		exec("virsh", ["-c", VIRSH_URI, ...args], opts);
	return {
		raw,
		async run(args, opts) {
			const result = await raw(args, opts);
			if (result.code !== 0) throw virshError(result.stderr);
			return result.stdout;
		},
	};
}

/** Refuses a name that is not a libvirt domain name (L2: nothing hostile reaches virsh). */
export function assertDomainName(name: string): void {
	const parsed = DomainName.safeParse(name);
	if (!parsed.success)
		throw new NeoError(
			"INVALID",
			`Invalid machine name: ${parsed.error.issues[0]?.message ?? "not allowed"}`,
		);
}

const UUID_LIKE =
	/^[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}$/i;

/**
 * virsh looks a `--domain` value up as a numeric id first and as a UUID second, and only then as a name. A domain
 * named `12` or `6b1f...` could therefore be mistaken for another domain.
 */
export const isAmbiguousDomainRef = (name: string): boolean =>
	/^[0-9]+$/.test(name) || UUID_LIKE.test(name);
