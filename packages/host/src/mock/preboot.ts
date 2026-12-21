import { type EncryptionStatus, NeoError } from "@neo/shared";

// What the mock helper answers to `preboot.status`, `preboot.attempts` and `preboot.refresh` (docs/encrypted-state.md). The mode comes from
// `NEO_MOCK_ENCRYPTION` (dev loop, e2e) or the helper's options:
//   none              a host without preboot encryption (the default)
//   fresh             encrypted by the move tool (layout fresh): every kernel's unlock environment is complete
//   inplace-running   encrypted in place, the background pass is at 42 %
//   inplace-done      encrypted in place, the pass has finished
//   check-failed      like fresh, but the kernel that boots next has an incomplete unlock environment; `preboot.refresh` repairs it
//   key-unseen        like fresh, with the recovery key not written down yet
// No key, password or path of a key is ever in an answer; the same shapes as the real helper's.

export type MockEncryptionMode =
	| "none"
	| "fresh"
	| "inplace-running"
	| "inplace-done"
	| "check-failed"
	| "key-unseen";

export const MOCK_ENCRYPTION_MODES: readonly MockEncryptionMode[] = [
	"none",
	"fresh",
	"inplace-running",
	"inplace-done",
	"check-failed",
	"key-unseen",
];

/** `NEO_MOCK_ENCRYPTION` as a mode; anything unknown (or unset) is `none`. */
export function mockEncryptionMode(
	env: string | undefined,
): MockEncryptionMode {
	const v = (env ?? "").trim();
	return (MOCK_ENCRYPTION_MODES as readonly string[]).includes(v)
		? (v as MockEncryptionMode)
		: "none";
}

const UUID = "0f1e2d3c-4b5a-4968-8777-6655443322ff";
const DEVICE = {
	partUuid: UUID,
	cipher: "aes-xts-plain64",
	keySize: 512,
	pbkdf: "argon2id",
	sectorSize: 4096,
	keyslots: [0, 1],
};
const OK = (kernel: string, builtAt: number) => ({
	kernel,
	ok: true,
	missing: [] as string[],
	builtAt,
});

export interface MockPreboot {
	mode: MockEncryptionMode;
	status(): EncryptionStatus;
	attempts(): { text: string | null };
	refresh(): { ok: boolean; lines: string[] };
	/** How many times `preboot.refresh` ran. */
	refreshCalls(): number;
}

export function createMockPreboot(
	mode: MockEncryptionMode,
	now: () => number = Date.now,
): MockPreboot {
	let repaired = false;
	let refreshes = 0;
	const status = (): EncryptionStatus => {
		if (mode === "none")
			return {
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
		const t = now();
		const failing = mode === "check-failed" && !repaired;
		const inplace = mode === "inplace-running" || mode === "inplace-done";
		return {
			configured: true,
			broken: null,
			layout: inplace ? "inplace" : "fresh",
			device: DEVICE,
			reencrypt:
				mode === "inplace-running"
					? {
							state: "running",
							bytesDone: 420_000_000_000,
							bytesTotal: 1_000_000_000_000,
							rateBps: 387_000_000,
							etaSeconds: 1500,
							at: t,
						}
					: mode === "inplace-done"
						? {
								state: "done",
								bytesDone: 1_000_000_000_000,
								bytesTotal: 1_000_000_000_000,
								rateBps: 0,
								etaSeconds: 0,
								at: t,
							}
						: null,
			initramfs: [
				OK("6.12.43+deb13-amd64", t - 86_400_000 * 3),
				failing
					? {
							kernel: "6.12.57+deb13-amd64",
							ok: false,
							missing: [
								"the network driver of the NIC (e1000e)",
								"dropbear host key",
							],
							builtAt: t - 3_600_000,
						}
					: OK("6.12.57+deb13-amd64", repaired ? t : t - 3_600_000),
			],
			pinnedKernel: "6.12.57+deb13-amd64",
			recoveryKeyPresent: true,
			recoveryKeyUnseen: mode === "key-unseen",
			reencryptOnline: mode === "inplace-running",
			inplaceStep: inplace
				? mode === "inplace-running"
					? "encrypt-running"
					: "encrypt-finished"
				: null,
			inplaceReason: null,
			grubSavedEntry:
				"gnulinux-advanced-0f1e2d3c>gnulinux-6.12.57+deb13-amd64-advanced-0f1e2d3c",
			sshLogins: 2,
			sshPort: 2222,
			tailscale: "host",
		};
	};
	return {
		mode,
		status,
		attempts: () => {
			if (mode === "none") return { text: null };
			const t = now();
			const line = (ago: number, source: string, result: string) =>
				JSON.stringify({
					at: new Date(t - ago).toISOString(),
					source,
					result,
				});
			return {
				text: [
					line(3 * 3_600_000 + 60_000, "192.168.1.77", "wrong"),
					line(3 * 3_600_000 + 30_000, "192.168.1.77", "wrong"),
					line(3 * 3_600_000, "ssh:192.168.1.20", "opened"),
				].join("\n"),
			};
		},
		refresh: () => {
			refreshes++;
			if (mode === "none")
				throw new NeoError("CONFLICT", "This host has no preboot encryption");
			repaired = true;
			return {
				ok: true,
				lines: [
					"an input of the unlock environment changed: rebuilding the initramfs images",
					"ok 6.12.43+deb13-amd64",
					"ok 6.12.57+deb13-amd64",
					"pinned 6.12.57+deb13-amd64",
				],
			};
		},
		refreshCalls: () => refreshes,
	};
}
