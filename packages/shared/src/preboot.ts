import { z } from "zod";

// Preboot disk encryption (docs/encrypted-state.md): the config the unlock environment is built from, and what neod shows about it.
// No password, key or secret of any kind appears in these shapes (preboot.test.ts walks the key names).

/** The GPT partition UUID that names the LUKS device (`/dev/disk/by-partuuid/<it>`). Lower case, as udev writes it. */
export const PartUuid = z
	.string()
	.regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);

/** /etc/neo/preboot.conf: one flat JSON line that install/preboot/lib.sh (`pb_conf_write`) writes and both bash and TS read. */
export const PrebootConfig = z.strictObject({
	version: z.literal(1),
	partUuid: PartUuid,
	mapper: z.literal("neo-root"),
	layout: z.enum(["fresh", "inplace"]),
	sshPort: z.number().int().min(1).max(65535),
	tailscale: z.enum(["host", "off"]),
	createdAt: z.number().int().nonnegative(),
});
export type PrebootConfig = z.infer<typeof PrebootConfig>;

/** The background encryption pass of an in-place host (`cryptsetup reencrypt --resume-only`). */
export const ReencryptProgress = z.strictObject({
	state: z.enum(["running", "paused", "done", "failed"]),
	bytesDone: z.number().int().nonnegative(),
	bytesTotal: z.number().int().nonnegative(),
	rateBps: z.number().nonnegative(),
	etaSeconds: z.number().nonnegative().nullable(),
	/** Epoch milliseconds of the last update. */
	at: z.number().int().nonnegative(),
});
export type ReencryptProgress = z.infer<typeof ReencryptProgress>;

/** The verdict of `neo-preboot check` on one kernel's initramfs image. */
export const InitramfsCheck = z.strictObject({
	kernel: z.string().min(1).max(120),
	ok: z.boolean(),
	missing: z.array(z.string().max(120)).max(20),
	/** Epoch milliseconds when the image was built. */
	builtAt: z.number().int().nonnegative(),
});
export type InitramfsCheck = z.infer<typeof InitramfsCheck>;

export const EncryptionStatus = z.strictObject({
	configured: z.boolean(),
	/** Why the host counts as encrypted but cannot be described (an invalid preboot.conf), or null. Fail closed. */
	broken: z.string().max(200).nullable(),
	layout: z.enum(["fresh", "inplace"]).nullable(),
	device: z
		.strictObject({
			partUuid: PartUuid,
			cipher: z.string().max(60),
			keySize: z.number().int().nonnegative(),
			pbkdf: z.string().max(30),
			sectorSize: z.number().int().nonnegative(),
			keyslots: z.array(z.number().int().min(0).max(31)).max(32),
		})
		.nullable(),
	reencrypt: ReencryptProgress.nullable(),
	initramfs: z.array(InitramfsCheck).max(20),
	pinnedKernel: z.string().max(120).nullable(),
	recoveryKeyPresent: z.boolean(),
	/** The owner has not yet confirmed that the recovery key was saved. */
	recoveryKeyUnseen: z.boolean(),
	/** The header of the volume still says `online-reencrypt`: the background pass has not ended (the header is the truth, the progress file is a hint). */
	reencryptOnline: z.boolean(),
	/** The step record of an in-place encryption on the ESP (`encrypt-running` ...), or null when there is none or it cannot be read. */
	inplaceStep: z.string().max(40).nullable(),
	/** Why the in-place run refused (`encrypt-refused`, `split-refused`): the reason the step record carries, one line, or null. */
	inplaceReason: z.string().max(200).nullable(),
	/** The GRUB entry that boots next (`saved_entry` of grubenv), or null when it is not known. */
	grubSavedEntry: z.string().max(200).nullable(),
	/** How many ssh logins (public keys, with the forced unlock command) the unlock environment is built with. Only the number leaves. */
	sshLogins: z.number().int().nonnegative(),
	sshPort: z.number().int().min(1).max(65535),
	tailscale: z.enum(["host", "off"]),
});
export type EncryptionStatus = z.infer<typeof EncryptionStatus>;

/**
 * Whether the kernel that boots next (`pinned`) has an unlock environment that passed `neo-preboot check`. Nothing is assumed good: no
 * pinned kernel, no verdict for it, or `ok: false` is "no". Shared by the reboot guard, the status card and Home.
 */
export function pinnedImageOk(
	pinned: string | null,
	checks: readonly Pick<InitramfsCheck, "kernel" | "ok">[],
): boolean {
	if (pinned === null || pinned === "") return false;
	return checks.find((c) => c.kernel === pinned)?.ok === true;
}

/**
 * What an in-place encryption has started before the host counts as encrypted (these states exist while there is no preboot.conf yet,
 * so they are read even when `configured` is false): a request that waits for the next reboot, and a split of /boot that was left
 * half done (the `boot-split` verdict of check.json). Both mean "a reboot now is not a normal reboot".
 *
 * `armed` is either request. They differ in what the reboot does, so the wording differs: `encryptArmed` stops at the unlock page and
 * waits for a new password; `splitArmed` (`split-requested`) shrinks the root and splits /boot and needs no password.
 */
export function inplacePending(
	status: Pick<EncryptionStatus, "inplaceStep" | "initramfs">,
): {
	armed: boolean;
	encryptArmed: boolean;
	splitArmed: boolean;
	splitUnfinished: boolean;
} {
	const encryptArmed = status.inplaceStep === "encrypt-requested";
	const splitArmed = status.inplaceStep === "split-requested";
	return {
		armed: encryptArmed || splitArmed,
		encryptArmed,
		splitArmed,
		splitUnfinished: status.initramfs.some(
			(c) => c.kernel === "boot-split" && !c.ok,
		),
	};
}

// ---- helper operations (apps/server/src/helper/preboot.ts) ----

/** `preboot.status`: root reads of the preboot config, the LUKS header (a few numbers), the check results, the encryption pass. No argument. */
export const PrebootStatusArgs = z.strictObject({});
export const PrebootStatusResult = EncryptionStatus;

/** `preboot.attempts`: the unlock environment's attempts file (root-only tmpfs) for the unlock log. No argument. */
export const PrebootAttemptsArgs = z.strictObject({});
export const PrebootAttemptsResult = z.strictObject({
	/** The end of `/run/neo-preboot/attempts` (JSON lines, no secret), or null when the file is not there. */
	text: z
		.string()
		.max(1024 * 1024)
		.nullable(),
});

/** `preboot.refresh`: runs `neo-preboot refresh --now` (rebuilds the images, checks them, pins the kernel). */
export const PrebootRefreshArgs = z.strictObject({});
export const PrebootRefreshResult = z.strictObject({
	ok: z.boolean(),
	/** The last lines of what it printed: one line each, plain text, cut. */
	lines: z.array(z.string().max(300)).max(50),
});
