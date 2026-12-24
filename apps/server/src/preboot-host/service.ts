import type { HelperClient } from "@neo/host";
import {
	type AttentionItem,
	EncryptionStatus,
	inplacePending,
	NeoError,
	PrebootAttemptsResult,
} from "@neo/shared";
import { prebootAttention } from "./attention.js";

// The server's side of preboot disk encryption: asks the root helper for the facts (`preboot.status`, a few numbers and the presence of
// files, never a key), keeps the last answer for Home and the lockout watch, and reads the unlock environment's attempts for the log.
// A host that is not preboot-encrypted is asked only when it `watch`es (the real host): the steps of an in-place encryption that come
// before a preboot.conf exists (an armed request, a refusal, a split of /boot that is not finished) are only in the helper's reach, and
// the answer of a plain host is two `lstat` calls that find nothing.

export const NOT_CONFIGURED: EncryptionStatus = {
	configured: false,
	broken: null,
	layout: null,
	device: null,
	reencrypt: null,
	initramfs: [],
	pinnedKernel: null,
	recoveryKeyPresent: false,
	recoveryKeyUnseen: false,
	reencryptOnline: false,
	inplaceStep: null,
	inplaceReason: null,
	grubSavedEntry: null,
	sshLogins: 0,
	sshPort: 2222,
	tailscale: "off",
};

export interface PrebootHostOptions {
	helper: Pick<HelperClient, "call">;
	/**
	 * Whether this host is preboot-encrypted (a preboot.conf, valid or not). A mock host decides by its mode. A function is asked
	 * every time, so a host that gets its preboot.conf while neod runs counts as encrypted from then on, without a restart.
	 */
	enabled: boolean | (() => boolean);
	/** Ask the helper and poll even when there is no preboot.conf (the real host): the states before the conf exists. */
	watch?: boolean;
	now: () => number;
	log?: { warn: (o: object, m: string) => void };
	/** An answer younger than this is reused (the card polls; each call runs cryptsetup in the helper). */
	ttlMs?: number;
	/** How often the status is read for Home. */
	pollMs?: number;
	/** How often while the host is not encrypted and nothing is armed or half done (default 10 minutes). */
	idlePollMs?: number;
	setRepeat?: (fn: () => void, ms: number) => unknown;
	clearRepeat?: (t: unknown) => void;
}

export class PrebootHost {
	private last: { at: number; status: EncryptionStatus } | null = null;
	private inFlight: Promise<EncryptionStatus> | null = null;
	private timer: unknown = null;
	constructor(private readonly o: PrebootHostOptions) {}

	/** A preboot.conf is there (valid or not). */
	get enabled(): boolean {
		return typeof this.o.enabled === "function"
			? this.o.enabled()
			: this.o.enabled;
	}

	/** The helper is asked: the host is encrypted, or it is a real host that may have an in-place encryption under way. */
	private get asks(): boolean {
		return this.enabled || this.o.watch === true;
	}

	/** The status now (or the one read less than `ttlMs` ago). A failure of the helper is an UNAVAILABLE error, never an empty status. */
	async status(opts: { fresh?: boolean } = {}): Promise<EncryptionStatus> {
		if (!this.asks) return NOT_CONFIGURED;
		const ttl = this.o.ttlMs ?? 10_000;
		if (
			!opts.fresh &&
			this.last &&
			this.o.now() - this.last.at < ttl &&
			this.last.at <= this.o.now()
		)
			return this.last.status;
		if (this.inFlight) return this.inFlight;
		const read = (async () => {
			const answer = await this.o.helper.call("preboot.status", {});
			const parsed = EncryptionStatus.safeParse(answer);
			if (!parsed.success)
				throw new NeoError(
					"UNAVAILABLE",
					"The helper gave no readable encryption status",
				);
			this.last = { at: this.o.now(), status: parsed.data };
			return parsed.data;
		})().finally(() => {
			this.inFlight = null;
		});
		this.inFlight = read;
		return read;
	}

	/** Marks the kept answer as too old: the next read asks the helper (after a rebuild, the answer of before is wrong). Home keeps its items meanwhile. */
	invalidate(): void {
		if (this.last) this.last = { ...this.last, at: Number.NEGATIVE_INFINITY };
	}

	/** The last status that was read, without asking. */
	cached(): EncryptionStatus | null {
		return this.last?.status ?? null;
	}

	attention(): AttentionItem[] {
		return this.asks ? prebootAttention(this.last?.status ?? null) : [];
	}

	/**
	 * A reboot now is not an ordinary one, by the last answer: an encryption of the system disk is armed (the host would stop at the
	 * unlock page), or a split of /boot is not finished. Auto-update never reboots by itself then. Not asked: the poll keeps it fresh.
	 */
	rebootWaits(): boolean {
		const s = this.last?.status;
		if (!s) return false;
		const p = inplacePending(s);
		return p.armed || p.splitUnfinished;
	}

	/** The end of the unlock environment's attempts file (JSON lines), or null. Only for the unlock log. */
	async attempts(): Promise<string | null> {
		const answer = await this.o.helper.call("preboot.attempts", {});
		const parsed = PrebootAttemptsResult.safeParse(answer);
		if (!parsed.success)
			throw new NeoError("UNAVAILABLE", "The helper gave no readable log");
		return parsed.data.text;
	}

	/**
	 * Nothing to watch closely, and read not long ago: the host is not encrypted and nothing is armed or half done. Each read is a line in
	 * the helper's journal and keeps the helper from going idle. The card reads for itself, and the guard before an automatic reboot reads
	 * afresh, so a request that neo-preboot arms is not missed there.
	 */
	private idle(): boolean {
		const last = this.last;
		if (!last || this.enabled) return false;
		const s = last.status;
		if (s.configured || s.broken !== null || s.inplaceStep !== null)
			return false;
		if (inplacePending(s).splitUnfinished) return false;
		return this.o.now() - last.at < (this.o.idlePollMs ?? 10 * 60_000);
	}

	/** Reads the status now and then, so Home hears of an incomplete image or a finished pass without anyone opening the card. */
	start(): void {
		if (!this.asks || this.timer !== null) return;
		const repeat =
			this.o.setRepeat ?? ((fn, ms) => setInterval(fn, ms).unref());
		const tick = () => {
			if (this.idle()) return;
			void this.status({ fresh: true }).catch(() =>
				this.o.log?.warn({}, "the encryption status could not be read"),
			);
		};
		tick();
		this.timer = repeat(tick, this.o.pollMs ?? 60_000);
	}

	stop(): void {
		if (this.timer === null) return;
		(this.o.clearRepeat ?? ((t) => clearInterval(t as NodeJS.Timeout)))(
			this.timer,
		);
		this.timer = null;
	}
}
