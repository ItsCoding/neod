import { z } from "zod";
import { BoxId } from "./ids.js";

// Systems that are ready to start: cloud images from their makers' own servers. The addresses are fixed here, so nobody can have neod fetch
// something else under one of these names; a new system, a new major version or a new address needs a release of neod. Every address is
// the maker's "latest" one, so a fetch gets the newest build. Looked at on 2026-12-29.

export const ReadySystemId = z.enum([
	"debian-13",
	"debian-12",
	"ubuntu-26.04",
	"ubuntu-24.04",
	"almalinux-9",
	"rocky-9",
]);
export type ReadySystemId = z.infer<typeof ReadySystemId>;

export const ReadyArch = z.enum(["x86_64", "aarch64"]);
export type ReadyArch = z.infer<typeof ReadyArch>;

export interface ReadySystem {
	id: ReadySystemId;
	label: string;
	maker: string;
	version: string;
	/** About what the file takes, for the list before it was ever fetched (measured on 2026-12-29, x86_64). */
	aboutBytes: number;
	/** The folder on the maker's server; `<arch>` is the maker's word for the processor, also in `file`. */
	folder: string;
	file: string;
	arch: Record<ReadyArch, string>;
	checksums: string;
	algo: "sha256" | "sha512";
	/** The signature over the checksum file; null: the maker signs none. */
	signature: string | null;
}

const DEB = { x86_64: "amd64", aarch64: "arm64" } as const;
const RPM = { x86_64: "x86_64", aarch64: "aarch64" } as const;

// Debian: `generic`, not `genericcloud`, whose kernel has no driver for the CD drive the first set-up lies in. AlmaLinux and Rocky Linux:
// version 9, as version 10 does not start on processors without x86-64-v3.
export const READY_SYSTEMS: readonly ReadySystem[] = [
	...(
		[
			["debian-13", "trixie", "13", 440e6],
			["debian-12", "bookworm", "12", 450e6],
		] as const
	).map(([id, release, version, aboutBytes]) => ({
		id,
		label: `Debian ${version}`,
		maker: "Debian",
		version,
		aboutBytes,
		folder: `https://cloud.debian.org/images/cloud/${release}/latest/`,
		file: `debian-${version}-generic-<arch>.qcow2`,
		arch: DEB,
		checksums: "SHA512SUMS",
		algo: "sha512" as const,
		signature: null,
	})),
	...(
		[
			["ubuntu-26.04", "resolute", "26.04", 850e6],
			["ubuntu-24.04", "noble", "24.04", 610e6],
		] as const
	).map(([id, release, version, aboutBytes]) => ({
		id,
		label: `Ubuntu ${version} LTS`,
		maker: "Ubuntu",
		version: `${version} LTS`,
		aboutBytes,
		folder: `https://cloud-images.ubuntu.com/releases/${release}/release/`,
		file: `ubuntu-${version}-server-cloudimg-<arch>.img`,
		arch: DEB,
		checksums: "SHA256SUMS",
		algo: "sha256" as const,
		signature: "SHA256SUMS.gpg",
	})),
	{
		id: "almalinux-9",
		label: "AlmaLinux 9",
		maker: "AlmaLinux",
		version: "9",
		aboutBytes: 585e6,
		folder: "https://repo.almalinux.org/almalinux/9/cloud/<arch>/images/",
		file: "AlmaLinux-9-GenericCloud-latest.<arch>.qcow2",
		arch: RPM,
		checksums: "CHECKSUM",
		algo: "sha256",
		signature: "CHECKSUM.asc",
	},
	{
		id: "rocky-9",
		label: "Rocky Linux 9",
		maker: "Rocky Linux",
		version: "9",
		aboutBytes: 650e6,
		folder: "https://dl.rockylinux.org/pub/rocky/9/images/<arch>/",
		file: "Rocky-9-GenericCloud-Base.latest.<arch>.qcow2",
		arch: RPM,
		checksums: "CHECKSUM",
		algo: "sha256",
		signature: "CHECKSUM.asc",
	},
];

/** The library name of a build fetched on `day` (`yyyymmdd`): each fetch is a file of its own, older ones stay until they are deleted. */
export function readyImageName(
	system: ReadySystem,
	arch: ReadyArch,
	day: string,
): string {
	const file = system.file
		.replace("<arch>", system.arch[arch])
		.replace(/[-.]latest/, "");
	return file.replace(/(\.[a-z0-9]+)$/, `-${day}$1`);
}

/** What the owner reads about how a ready system is checked. */
export const readyCheckText = (system: ReadySystem): string =>
	system.signature
		? "Checksum signed by the maker"
		: "Checksum from the maker's server over https; the maker signs none for these images";

export const ReadyListInput = z.object({ box: BoxId.optional() }).optional();
/** Strict: a call that tries to say an address is refused, not obeyed in part. */
export const ReadyGetInput = z.strictObject({
	id: ReadySystemId,
	/** The box whose library the image goes into; absent means this server. */
	box: BoxId.optional(),
});
export type ReadyGetInput = z.infer<typeof ReadyGetInput>;

export const ReadySystemView = z.object({
	id: ReadySystemId,
	label: z.string(),
	/** The maker's server. */
	host: z.string(),
	signed: z.boolean(),
	/** How the file is checked, as a sentence. */
	check: z.string(),
	/** The day of the maker's newest list that neod has used; null before the first fetch. */
	listDate: z.string().nullable(),
	/** The builds of it in the library, newest first. */
	have: z.array(
		z.object({ name: z.string(), makerDate: z.string().nullable() }),
	),
});
export type ReadySystemView = z.infer<typeof ReadySystemView>;
