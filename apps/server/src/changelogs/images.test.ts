import type { ImageUpdateView } from "@neo/shared";
import { describe, expect, test } from "vitest";
import {
	type ImageDeps,
	NO_VERSIONS,
	OCI_REVISION,
	OCI_SOURCE,
	OCI_VERSION,
	ociLabels,
	readRemoteLabels,
	resolveImage,
} from "./images.js";

const image: ImageUpdateView = {
	ref: "ghcr.io/immich-app/immich-server:release",
	localDigest: `sha256:${"a".repeat(64)}`,
	remoteDigest: `sha256:${"b".repeat(64)}`,
	checkedAt: 1,
	error: null,
	usedBy: ["immich"],
	containers: 1,
};

const deps = (
	local: Record<string, string> | null,
	remote: Record<string, string> | Error,
): ImageDeps => ({
	localLabels: async () => local,
	remoteLabels: async () => {
		if (remote instanceof Error) throw remote;
		return remote;
	},
});

describe("resolveImage", () => {
	test("different version labels give the versions, the source and the revisions", async () => {
		const out = await resolveImage(
			deps(
				{ [OCI_VERSION]: "v1.120.2", [OCI_REVISION]: "aaa" },
				{
					[OCI_VERSION]: "v1.124.0",
					[OCI_SOURCE]: "https://github.com/immich-app/immich",
					[OCI_REVISION]: "bbb",
				},
			),
			image,
		);
		expect(out).toEqual({
			kind: "versions",
			source: "https://github.com/immich-app/immich",
			versionFrom: "v1.120.2",
			versionTo: "v1.124.0",
			revisionFrom: "aaa",
			revisionTo: "bbb",
		});
	});

	test("no version label on either side, or the same version: only the digest changed", async () => {
		for (const [local, remote] of [
			[{}, {}],
			[{ [OCI_VERSION]: "1.0" }, {}],
			[{}, { [OCI_VERSION]: "1.0" }],
			[{ [OCI_VERSION]: "1.0" }, { [OCI_VERSION]: "1.0" }],
		] as const) {
			expect(
				await resolveImage(deps({ ...local }, { ...remote }), image),
			).toEqual({
				kind: "no-versions",
				reason: NO_VERSIONS,
			});
		}
		expect(await resolveImage(deps(null, {}), image)).toMatchObject({
			kind: "no-versions",
		});
	});

	test("a registry that cannot be read is unreadable, with the reason", async () => {
		expect(
			await resolveImage(
				deps({}, new Error("the registry's rate limit")),
				image,
			),
		).toEqual({
			kind: "unreadable",
			reason: "couldn't read the new image: the registry's rate limit",
		});
		expect(
			await resolveImage(deps({}, {}), { ...image, remoteDigest: null }),
		).toMatchObject({
			kind: "unreadable",
		});
	});
});

describe("ociLabels", () => {
	test("keeps the three OCI keys, cleaned and cut to 300 characters; nothing else", () => {
		const out = ociLabels({
			[OCI_VERSION]: "1.2.3\u001b[31m\n",
			[OCI_SOURCE]: "x".repeat(500),
			other: "kept?",
			[OCI_REVISION]: 5,
		});
		expect(out[OCI_VERSION]).toBe("1.2.3");
		expect(out[OCI_SOURCE]).toHaveLength(300);
		expect(Object.keys(out)).toEqual([OCI_VERSION, OCI_SOURCE]);
	});
});

describe("readRemoteLabels", () => {
	const manifestDigest = `sha256:${"c".repeat(64)}`;
	const configDigest = `sha256:${"d".repeat(64)}`;
	const attestation = `sha256:${"e".repeat(64)}`;
	const answer = (body: unknown, status = 200) => ({
		status,
		headers: {},
		body: JSON.stringify(body),
	});

	/** A registry with an index (amd64 manifest and an attestation), a manifest with annotations and a config with labels. */
	function registry(
		overrides: {
			configLabels?: Record<string, string>;
			noAmd64?: boolean;
		} = {},
	) {
		const paths: string[] = [];
		const request = (async (_name: unknown, path: string) => {
			paths.push(path);
			if (path.endsWith(`/manifests/${image.remoteDigest}`))
				return answer({
					schemaVersion: 2,
					annotations: { [OCI_SOURCE]: "https://github.com/o/index" },
					manifests: [
						{
							digest: attestation,
							platform: { os: "unknown", architecture: "unknown" },
							annotations: {
								"vnd.docker.reference.type": "attestation-manifest",
							},
						},
						{
							digest: manifestDigest,
							platform: {
								os: "linux",
								architecture: overrides.noAmd64 ? "arm64" : "amd64",
							},
						},
					],
				});
			if (path.endsWith(`/manifests/${manifestDigest}`))
				return answer({
					annotations: {
						[OCI_VERSION]: "from-annotation",
						[OCI_REVISION]: "rev",
					},
					config: { digest: configDigest },
				});
			if (path.endsWith(`/blobs/${configDigest}`))
				return answer({
					config: {
						Labels: overrides.configLabels ?? { [OCI_VERSION]: "v1.124.0" },
					},
				});
			return answer({}, 404);
		}) as never;
		return { request, paths };
	}

	test("follows an index to its linux/amd64 manifest and the config; config labels win over annotations", async () => {
		const { request, paths } = registry();
		const labels = await readRemoteLabels(
			image.ref,
			image.remoteDigest as string,
			undefined,
			{ allowLan: false },
			request,
		);
		expect(labels).toEqual({
			[OCI_VERSION]: "v1.124.0",
			[OCI_SOURCE]: "https://github.com/o/index",
			[OCI_REVISION]: "rev",
		});
		expect(paths).toEqual([
			`/v2/immich-app/immich-server/manifests/${image.remoteDigest}`,
			`/v2/immich-app/immich-server/manifests/${manifestDigest}`,
			`/v2/immich-app/immich-server/blobs/${configDigest}`,
		]);
	});

	test("an index without a linux/amd64 manifest gives the index's own annotations", async () => {
		const { request } = registry({ noAmd64: true });
		expect(
			await readRemoteLabels(
				image.ref,
				image.remoteDigest as string,
				undefined,
				{ allowLan: false },
				request,
			),
		).toEqual({ [OCI_SOURCE]: "https://github.com/o/index" });
	});

	test("refuses a value that is not a digest and turns registry answers into plain reasons", async () => {
		await expect(
			readRemoteLabels(image.ref, "latest/../x", undefined, {
				allowLan: false,
			}),
		).rejects.toThrow(/not a digest/);
		const statuses: Array<[number, RegExp]> = [
			[404, /does not have it/],
			[401, /needs a login/],
			[429, /rate limit/],
			[500, /answered 500/],
		];
		for (const [status, message] of statuses) {
			const request = (async () => ({
				status,
				headers: {},
				body: "",
			})) as never;
			await expect(
				readRemoteLabels(
					image.ref,
					image.remoteDigest as string,
					undefined,
					{ allowLan: false },
					request,
				),
			).rejects.toThrow(message);
		}
		const junk = (async () => ({
			status: 200,
			headers: {},
			body: "<html>",
		})) as never;
		await expect(
			readRemoteLabels(
				image.ref,
				image.remoteDigest as string,
				undefined,
				{ allowLan: false },
				junk,
			),
		).rejects.toThrow(/unexpected/);
	});
});
