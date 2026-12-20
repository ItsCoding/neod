import type { ImageUpdateView } from "@neo/shared";
import {
	type ImageName,
	parseImageName,
	type RegistryAuthInput,
	type RegistryOptions,
	registryRequest,
} from "../docker/registry.js";
import { clean } from "./text.js";

// What an image says about its own version (spec 7.2): the labels and annotations `org.opencontainers.image.version`, `.source`
// and `.revision` of the image this host runs and of the digest the registry has now. Read, never executed.

export const OCI_VERSION = "org.opencontainers.image.version";
export const OCI_SOURCE = "org.opencontainers.image.source";
export const OCI_REVISION = "org.opencontainers.image.revision";
export const NO_VERSIONS = "Only the digest changed; no versions to compare";

export type Labels = Record<string, string>;

export interface ImageDeps {
	/** The OCI labels of the image this host runs under `ref` (from a container that uses it); null when none can be read. */
	localLabels(ref: string): Promise<Labels | null>;
	/** The OCI labels and annotations of the image behind `digest` in the registry; throws when they cannot be read. */
	remoteLabels(ref: string, digest: string): Promise<Labels>;
}

export type ImageVersions =
	| {
			kind: "versions";
			source: string | null;
			versionFrom: string;
			versionTo: string;
			revisionFrom: string | null;
			revisionTo: string | null;
	  }
	| { kind: "no-versions"; reason: string }
	| { kind: "unreadable"; reason: string };

const MAX_LABEL = 300;
const KEEP = [OCI_VERSION, OCI_SOURCE, OCI_REVISION] as const;

/** Only the three OCI keys, as cleaned text of at most 300 characters. */
export function ociLabels(
	raw: Record<string, unknown> | null | undefined,
): Labels {
	const out: Labels = {};
	for (const key of KEEP) {
		const value = raw?.[key];
		if (typeof value === "string" && value.trim() !== "")
			out[key] = clean(value).replace(/\s+/g, " ").trim().slice(0, MAX_LABEL);
	}
	return out;
}

/**
 * The versions of an image update, from the labels of the running image and of the registry's. Without a version label on
 * both sides, or with the same version on both (a rebuild), only the digest changed. A registry that cannot be read is
 * `unreadable`: nothing is known about the new image.
 */
export async function resolveImage(
	deps: ImageDeps,
	image: ImageUpdateView,
): Promise<ImageVersions> {
	if (!image.remoteDigest)
		return { kind: "unreadable", reason: "the registry's digest is not known" };
	const local = (await deps.localLabels(image.ref).catch(() => null)) ?? {};
	let remote: Labels;
	try {
		remote = await deps.remoteLabels(image.ref, image.remoteDigest);
	} catch (error) {
		const why = (error instanceof Error ? error.message : String(error))
			.replace(/\s+/g, " ")
			.slice(0, 160);
		return {
			kind: "unreadable",
			reason: `couldn't read the new image: ${why}`,
		};
	}
	const versionFrom = local[OCI_VERSION];
	const versionTo = remote[OCI_VERSION];
	if (!versionFrom || !versionTo || versionFrom === versionTo)
		return { kind: "no-versions", reason: NO_VERSIONS };
	return {
		kind: "versions",
		source: remote[OCI_SOURCE] ?? local[OCI_SOURCE] ?? null,
		versionFrom,
		versionTo,
		revisionFrom: local[OCI_REVISION] ?? null,
		revisionTo: remote[OCI_REVISION] ?? null,
	};
}

// ---- the registry side ----

const DIGEST = /^sha256:[a-f0-9]{64}$/;
const ACCEPT = [
	"application/vnd.oci.image.index.v1+json",
	"application/vnd.docker.distribution.manifest.list.v2+json",
	"application/vnd.oci.image.manifest.v1+json",
	"application/vnd.docker.distribution.manifest.v2+json",
].join(", ");

type Request = typeof registryRequest;

interface Descriptor {
	digest?: unknown;
	platform?: { os?: unknown; architecture?: unknown };
	annotations?: Record<string, unknown>;
}

async function getJson(
	request: Request,
	name: ImageName,
	path: string,
	auth: RegistryAuthInput | undefined,
	opts: RegistryOptions,
	accept: string,
): Promise<Record<string, unknown>> {
	const res = await request(name, path, "GET", auth, opts, accept);
	if (res.status === 404) throw new Error("the registry does not have it");
	if (res.status === 401 || res.status === 403)
		throw new Error("the registry needs a login for this image");
	if (res.status === 429) throw new Error("the registry's rate limit");
	if (res.status !== 200)
		throw new Error(`the registry answered ${res.status}`);
	let doc: unknown;
	try {
		doc = JSON.parse(res.body);
	} catch {
		throw new Error("the registry sent something unexpected");
	}
	if (typeof doc !== "object" || doc === null || Array.isArray(doc))
		throw new Error("the registry sent something unexpected");
	return doc as Record<string, unknown>;
}

/**
 * The OCI labels of the image a digest names: the config's `Labels`, then the manifest's annotations, then the index's. An
 * index is followed to its linux/amd64 manifest (attestation manifests are skipped). Three small requests at most, through
 * the same client, address filter and credentials as the update check.
 */
export async function readRemoteLabels(
	ref: string,
	digest: string,
	auth: RegistryAuthInput | undefined,
	opts: RegistryOptions,
	request: Request = registryRequest,
): Promise<Labels> {
	if (!DIGEST.test(digest)) throw new Error("not a digest");
	const name = parseImageName(ref.split("@")[0] ?? ref);
	let doc = await getJson(
		request,
		name,
		`/v2/${name.repo}/manifests/${digest}`,
		auth,
		opts,
		ACCEPT,
	);
	const sources: Array<Record<string, unknown> | undefined> = [];
	if (Array.isArray(doc.manifests)) {
		sources.push(doc.annotations as Record<string, unknown> | undefined);
		const chosen = (doc.manifests as Descriptor[]).find(
			(m) =>
				m.platform?.os === "linux" &&
				m.platform?.architecture === "amd64" &&
				typeof m.digest === "string" &&
				m.annotations?.["vnd.docker.reference.type"] !== "attestation-manifest",
		);
		if (
			!chosen ||
			typeof chosen.digest !== "string" ||
			!DIGEST.test(chosen.digest)
		)
			return ociLabels(Object.assign({}, ...sources));
		doc = await getJson(
			request,
			name,
			`/v2/${name.repo}/manifests/${chosen.digest}`,
			auth,
			opts,
			ACCEPT,
		);
	}
	sources.push(doc.annotations as Record<string, unknown> | undefined);
	const config = doc.config as { digest?: unknown } | undefined;
	let configLabels: Record<string, unknown> | undefined;
	if (typeof config?.digest === "string" && DIGEST.test(config.digest)) {
		const blob = await getJson(
			request,
			name,
			`/v2/${name.repo}/blobs/${config.digest}`,
			auth,
			opts,
			"application/vnd.oci.image.config.v1+json, application/vnd.docker.container.image.v1+json",
		);
		configLabels = (
			blob.config as { Labels?: Record<string, unknown> } | undefined
		)?.Labels;
	}
	// Later sources win in Object.assign, so list the weakest first: index, manifest, config.
	return ociLabels(Object.assign({}, ...sources, configLabels ?? {}));
}
