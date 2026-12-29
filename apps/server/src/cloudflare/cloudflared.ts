import {
	chmodSync,
	closeSync,
	existsSync,
	mkdirSync,
	openSync,
	readSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import type { UnitControl } from "@neo/host";
import { NeoError, plainLine } from "@neo/shared";
import type { TunnelProcess } from "./service.js";

// neo's side of the cloudflared unit (3.12): the token file the unit copies into its private runtime directory and reads
// with --token-file (so the token is never on argv, in the unit file or in `systemctl show`), restart/stop through the polkit-limited UnitControl, the state of
// the unit and of cloudflared's own /ready on the loopback metrics port, and the tail of its log file.

export const CLOUDFLARED_UNIT = "neo-cloudflared.service";

export interface CloudflaredOptions {
	units: UnitControl;
	/** Written by neo (0600), read by systemd as root for the unit's credential. */
	tokenFile: string;
	/** cloudflared's `--logfile`, readable through the group neo-cloudflared. */
	logFile: string;
	/** cloudflared's `--metrics` address. */
	metrics: string;
	fetch?: typeof fetch;
}

/** A tunnel token is base64 (a JSON blob): nothing else is ever written to the file. */
const TOKEN_RE = /^[A-Za-z0-9+/_=.-]{20,4096}$/;
const TAIL_BYTES = 256 * 1024;

export class Cloudflared implements TunnelProcess {
	constructor(private readonly o: CloudflaredOptions) {}

	/** Atomically, with mode 0600 from the first byte: nobody reads a half-written or world-readable token. */
	writeToken(token: string): void {
		if (!TOKEN_RE.test(token))
			throw new NeoError("INVALID", "That does not look like a tunnel token");
		mkdirSync(dirname(this.o.tokenFile), { recursive: true, mode: 0o700 });
		const tmp = `${this.o.tokenFile}.new`;
		rmSync(tmp, { force: true });
		writeFileSync(tmp, token, { mode: 0o600, flag: "wx" });
		chmodSync(tmp, 0o600);
		renameSync(tmp, this.o.tokenFile);
	}

	removeToken(): void {
		rmSync(this.o.tokenFile, { force: true });
	}

	hasToken(): boolean {
		return existsSync(this.o.tokenFile);
	}

	async restart(): Promise<void> {
		await this.o.units.restart(CLOUDFLARED_UNIT);
	}

	async stop(): Promise<void> {
		await this.o.units.stop(CLOUDFLARED_UNIT);
	}

	async status(): Promise<{
		active: boolean;
		ready: boolean;
		version: string | null;
	}> {
		const active = await this.o.units.isActive(CLOUDFLARED_UNIT);
		if (!active) return { active, ready: false, version: null };
		const doFetch = this.o.fetch ?? fetch;
		let ready = false;
		try {
			const response = await doFetch(`${this.o.metrics}/ready`, {
				signal: AbortSignal.timeout(2_000),
				redirect: "error",
			});
			ready = response.ok;
			await response.body?.cancel();
		} catch {
			// not answering: not ready
		}
		let version: string | null = null;
		try {
			const response = await doFetch(`${this.o.metrics}/metrics`, {
				signal: AbortSignal.timeout(2_000),
				redirect: "error",
			});
			const text = await response.text();
			version =
				/build_info\{[^}]*version="([0-9A-Za-z._-]{1,40})"/.exec(text)?.[1] ??
				null;
		} catch {
			// no version
		}
		return { active, ready, version };
	}

	/** The last `lines` lines of the log, each cut and cleaned. A missing file is an empty log. */
	async logs(lines: number): Promise<string[]> {
		let fd: number;
		try {
			fd = openSync(this.o.logFile, "r");
		} catch {
			return [];
		}
		try {
			const size = statSync(this.o.logFile).size;
			const start = Math.max(0, size - TAIL_BYTES);
			const buffer = Buffer.alloc(size - start);
			readSync(fd, buffer, 0, buffer.length, start);
			const text = buffer.toString("utf8");
			const all = text.split("\n");
			// the first line of a tail that starts mid-file is probably cut
			if (start > 0) all.shift();
			return all
				.filter((l) => l !== "")
				.slice(-lines)
				.map((l) => plainLine(l).slice(0, 500));
		} finally {
			closeSync(fd);
		}
	}
}
