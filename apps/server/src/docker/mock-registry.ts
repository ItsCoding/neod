import { type DockerDriver, mockRemoteDigest } from "@neo/host";
import type { remoteDigest } from "./registry.js";
import { repoKey } from "./update-check.js";

/**
 * The registry of the mock host (NEO_HOST=mock): a tag that has an update (the dummy's one) answers with the digest the
 * mock Docker driver gives it once pulled; every other reference answers with the digest this host has, so nothing else
 * is flagged. Nothing leaves the machine, so e2e runs never ask Docker Hub.
 */
export function mockRegistryRemote(docker: DockerDriver): typeof remoteDigest {
	return async (ref) => {
		const [name, tag = "latest"] = splitTag(ref);
		const updated = mockRemoteDigest(`${name}:${tag}`);
		if (updated) return updated;
		const key = repoKey(ref);
		for (const image of await docker.images())
			for (const digest of image.repoDigests)
				if (repoKey(digest) === key) return digest.split("@")[1] ?? "";
		throw new Error("the mock registry does not know this image");
	};
}

function splitTag(ref: string): [string, string | undefined] {
	const bare = ref.split("@")[0] ?? ref;
	const at = bare.lastIndexOf(":");
	return at > bare.lastIndexOf("/")
		? [bare.slice(0, at), bare.slice(at + 1)]
		: [bare, undefined];
}
