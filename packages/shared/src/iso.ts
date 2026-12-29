import { z } from "zod";
import { BoxId } from "./ids.js";
import { JobId } from "./jobs.js";
import { DiskTarget, DomainName, IsoName, NasPoolName } from "./machines.js";
import { MountName, ShareRelPath } from "./storage.js";
import { EpochMs } from "./terminal.js";

/** Wire constants of the ISO chunk upload (`PUT /upload/iso/<uploadId>`). */
export const ISO_UPLOAD = {
	CHUNK_BYTES: 8_388_608,
	MAX_BYTES: 68_719_476_736,
	PATH: "/upload/iso/",
	OFFSET_HEADER: "x-neo-offset",
} as const;

/**
 * What is said of an image name that is taken. An upload or a download that ends with it has made no file: the server reads
 * the sentence to tell so (`machines/image-copies.ts`).
 */
export const imageNameTaken = (name: string): string =>
	`An image named ${name} already exists`;

/**
 * The CDs neod makes for the first start of a machine are files of the library called `neo-seed-<machine uuid>.iso`. They are neod's own:
 * the library does not show them, and no upload, download, attach or delete goes by such a name.
 */
export const SEED_PREFIX = "neo-seed-";
export const isSeedName = (name: string): boolean =>
	name.toLowerCase().startsWith(SEED_PREFIX);

export const IsoKind = z.enum(["installer", "drivers", "disk-image", "other"]);
export type IsoKind = z.infer<typeof IsoKind>;

const IsoPool = z.union([z.literal("neo-iso"), NasPoolName]);
const Sha256 = z.string().regex(/^[a-f0-9]{64}$/);

/** The formats a disk image of the library may have. */
export const ImageFormat = z.enum(["qcow2", "raw", "vmdk", "vhdx", "vhd"]);
export type ImageFormat = z.infer<typeof ImageFormat>;

/** Where a disk image came from: sent by the owner, fetched from an address, a ready system, or a machine's disk. */
export const ImageOrigin = z.object({
	kind: z.enum(["upload", "address", "ready", "machine"]),
	/** The ready system's id or the machine's name. An address is never kept: it can carry a token. */
	ref: z.string().optional(),
	/** The day the maker gave the file, for a ready system. */
	makerDate: z.string().optional(),
});
export type ImageOrigin = z.infer<typeof ImageOrigin>;

export const IsoImage = z.object({
	name: IsoName,
	pool: IsoPool,
	/** The subfolder of the NAS folder the image lies in (`neo-nas-<hex>` pools); null at the top and in `neo-iso`. */
	folder: z.string().nullable(),
	/** Set on NAS images while their share does not answer: they cannot be attached or read now. */
	unavailable: z.boolean().optional(),
	/** The box whose library holds it, when the list is of every box; absent means this server. */
	box: BoxId.optional(),
	/** A job is copying this file to the box now: it is not whole yet. */
	copying: z.boolean().optional(),
	/** A copy of this file to the box broke off: it is not to be used, only deleted. */
	incomplete: z.boolean().optional(),
	/** The size libvirt tells: for a disk image that is what its header says, not what the file takes (see `fileBytes`). */
	sizeBytes: z.number().int().nonnegative(),
	/**
	 * Of a disk image that neod has checked, as long as the file is the one it checked: its format, what the file takes and how big the disk
	 * in it is (unknown for a compressed one, which is checked when it is used). `checked` is false for a disk image without that.
	 */
	checked: z.boolean().optional(),
	format: ImageFormat.optional(),
	compressed: z.boolean().optional(),
	fileBytes: z.number().int().nonnegative().optional(),
	virtualBytes: z.number().int().positive().optional(),
	origin: ImageOrigin.optional(),
	kind: IsoKind,
	addedAt: EpochMs.nullable(),
	/** `attached`: in the machine's CD drive. `source`: the machine was made from it, as a copy, and does not need it any more. */
	usedBy: z.array(
		z.object({
			machine: DomainName,
			how: z.enum(["attached", "source"]),
		}),
	),
});
export type IsoImage = z.infer<typeof IsoImage>;

const UploadId = z.string().regex(/^[a-f0-9]{32}$/);

export const IsoUploadBeginInput = z.object({
	name: IsoName,
	sizeBytes: z.number().int().min(1).max(ISO_UPLOAD.MAX_BYTES),
	/** The box whose library the image goes into; absent means this server. */
	box: BoxId.optional(),
});
export type IsoUploadBeginInput = z.infer<typeof IsoUploadBeginInput>;

export const IsoUploadBeginResult = z.object({
	uploadId: UploadId,
	chunkBytes: z.number().int().positive(),
});
export type IsoUploadBeginResult = z.infer<typeof IsoUploadBeginResult>;

export const IsoUploadIdInput = z.object({ uploadId: UploadId });
export type IsoUploadIdInput = z.infer<typeof IsoUploadIdInput>;

export const IsoUploadStatus = z.object({
	receivedBytes: z.number().int().nonnegative(),
	sizeBytes: z.number().int().nonnegative(),
});
export type IsoUploadStatus = z.infer<typeof IsoUploadStatus>;

export const IsoUploadFinishInput = z.object({
	uploadId: UploadId,
	sha256: Sha256.optional(),
});
export type IsoUploadFinishInput = z.infer<typeof IsoUploadFinishInput>;

export const IsoUploadFinishResult = z.object({ jobId: JobId });
export type IsoUploadFinishResult = z.infer<typeof IsoUploadFinishResult>;

export const IsoNameInput = z.object({
	name: IsoName,
	pool: IsoPool,
	/** The box whose library holds the image; absent means this server. */
	box: BoxId.optional(),
});
export type IsoNameInput = z.infer<typeof IsoNameInput>;

export const IsoDownloadInput = z.object({
	url: z.url({ protocol: /^https?$/ }).max(2048),
	name: IsoName,
	sha256: Sha256.optional(),
	allowLan: z.boolean(),
	/** The box whose library the image goes into (box 1 fetches it and sends it over); absent means this server. */
	box: BoxId.optional(),
});
export type IsoDownloadInput = z.infer<typeof IsoDownloadInput>;

/** Makes an image of the library from a disk of a machine that is off. */
export const ImageFromDiskInput = z.strictObject({
	machine: DomainName,
	target: DiskTarget,
	/** The image is a compressed QCOW2 file, and its name says so. */
	name: IsoName.refine((name) => name.endsWith(".qcow2"), {
		message: "must end in .qcow2",
	}),
	/** The box whose library it goes into; absent means the machine's. */
	box: BoxId.optional(),
});
export type ImageFromDiskInput = z.infer<typeof ImageFromDiskInput>;

export const ImageFromDiskPlanInput = z.strictObject({ machine: DomainName });
/** What the owner has to know before an image is made of a machine's disk. The words are the server's, so every caller has them. */
export const ImageFromDiskPlan = z.object({
	/** What is in the image, and who gets it. */
	contains: z.string(),
	/** What to run in the machine before it is shut down for this; null when neod knows nothing for its system. */
	prepare: z.object({ why: z.string(), command: z.string() }).nullable(),
});
export type ImageFromDiskPlan = z.infer<typeof ImageFromDiskPlan>;
/** The job, and the plan again for a caller that did not ask for it before. */
export const ImageFromDiskStarted = IsoUploadFinishResult.extend({
	plan: ImageFromDiskPlan,
});

/**
 * The ISO folder on a mounted NAS share: `/mnt/neo/<mount>/<folder>` (empty folder = the share itself), and with
 * `includeSubfolders` each direct subfolder is a pool of its own. `mount: null` means no NAS folder is set.
 */
export const NasSetting = z.strictObject({
	mount: MountName.nullable(),
	folder: ShareRelPath,
	includeSubfolders: z.boolean(),
});
export type NasSetting = z.infer<typeof NasSetting>;
export const NAS_UNSET: NasSetting = {
	mount: null,
	folder: "",
	includeSubfolders: false,
};

export const NasEntry = z.object({
	name: z.string(),
	dir: z.boolean(),
	sizeBytes: z.number().int().nonnegative().nullable(),
});
export type NasEntry = z.infer<typeof NasEntry>;

/**
 * Which box's library to list; absent means this server. `boxes`: the libraries of this server and of every box that
 * answers, each image saying which box it is on.
 */
export const IsoListInput = z
	.object({ box: BoxId.optional(), boxes: z.boolean().optional() })
	.optional();
export type IsoListInput = z.infer<typeof IsoListInput>;
