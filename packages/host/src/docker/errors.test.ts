import { describe, expect, test } from "vitest";
import { dockerError, firstErrorLine } from "./errors.js";

// One case per row of the mapping table. The texts are what docker 28 and compose 2.3x print.
const rows: [string, string, string, string?][] = [
	[
		"No such container",
		"Error response from daemon: No such container: 0123456789ab",
		"NOT_FOUND",
	],
	["No such object", "Error: No such object: abc", "NOT_FOUND"],
	[
		"No such image",
		"Error response from daemon: No such image: sha256:abc",
		"NOT_FOUND",
	],
	[
		"no such volume",
		"Error response from daemon: get blog_data: no such volume",
		"NOT_FOUND",
	],
	[
		"network not found",
		"Error response from daemon: network blog_default not found",
		"NOT_FOUND",
	],
	[
		"name in use",
		'Error response from daemon: Conflict. The container name "/web" is already in use by container "abc". You have to remove (or rename) that container to be able to reuse that name.',
		"CONFLICT",
	],
	[
		"endpoints",
		"Error response from daemon: error while removing network: network blog_default id 4f has active endpoints",
		"CONFLICT",
	],
	[
		"image in use",
		"Error response from daemon: conflict: unable to delete 1a2b3c4d5e6f (cannot be forced) - image is being used by running container deadbeef0123",
		"CONFLICT",
	],
	[
		"volume in use",
		"Error response from daemon: remove blog_data: volume is in use - [abc]",
		"CONFLICT",
	],
	[
		"pool overlap",
		"Error response from daemon: invalid pool request: Pool overlaps with other one on this address space",
		"CONFLICT",
		"the subnet overlaps another network",
	],
	[
		"cannot connect",
		"Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?",
		"UNAVAILABLE",
		"Docker is not reachable (is neo in the docker group?)",
	],
	[
		"permission denied",
		"permission denied while trying to connect to the Docker daemon socket at unix:///var/run/docker.sock",
		"UNAVAILABLE",
		"Docker is not reachable (is neo in the docker group?)",
	],
	[
		"pull access denied",
		"Error response from daemon: pull access denied for acme/private, repository does not exist or may require 'docker login'",
		"NOT_FOUND",
		"image acme/private not found or private",
	],
	[
		"manifest unknown",
		"Error response from daemon: manifest for localhost:5000/neo-test/web:9 not found: manifest unknown: manifest unknown",
		"NOT_FOUND",
		"image localhost:5000/neo-test/web:9 not found or private",
	],
	[
		"failed to resolve reference",
		'Error response from daemon: failed to resolve reference "docker.io/library/nope:1": docker.io/library/nope:1: not found',
		"NOT_FOUND",
		"image docker.io/library/nope:1 not found or private",
	],
	[
		"unauthorized",
		'Error response from daemon: failed to resolve reference "localhost:5001/neo-test/web:1": failed to authorize: failed to fetch anonymous token: unauthorized: authentication required',
		"NOT_FOUND",
		"image localhost:5001/neo-test/web:1 not found or private",
	],
	[
		"rate limit",
		"Error response from daemon: toomanyrequests: You have reached your unauthenticated pull rate limit.",
		"UNAVAILABLE",
		"the registry rate limit was hit; add credentials under Images > Registries",
	],
	[
		"bind source",
		'Error response from daemon: invalid mount config for type "bind": bind source path does not exist: /mnt/neo/nas/media',
		"CONFLICT",
		"bind source path does not exist: /mnt/neo/nas/media",
	],
	[
		"full disk",
		"write /var/lib/docker/tmp/x: no space left on device",
		"UNAVAILABLE",
		"the Docker disk is full",
	],
	[
		"other",
		"Error response from daemon: something odd happened\nand more",
		"INTERNAL",
		"something odd happened",
	],
];

describe("dockerError", () => {
	for (const [name, text, code, message] of rows) {
		test(`${name} is ${code}`, () => {
			const e = dockerError(text);
			expect(e.code).toBe(code);
			if (message) expect(e.message).toBe(message);
			expect(e.message).not.toContain("\n");
		});
	}

	test("compose errors about the file are INVALID with the first line", () => {
		for (const text of [
			"yaml: line 3: did not find expected ',' or ']'\nmore",
			"validating /srv/stacks/blog/compose.yaml: services.web additional property foo is not allowed",
			"services.web.ports must be a list",
			'invalid interpolation format for services.web.image: "${X"',
		]) {
			const e = dockerError(text, { compose: true });
			expect(e.code).toBe("INVALID");
			expect(e.message).not.toContain("\n");
		}
	});

	test("a pull failure names the image from the call when the text does not", () => {
		expect(dockerError("pull access denied", { ref: "acme/x:1" }).message).toBe(
			"image acme/x:1 not found or private",
		);
	});

	test("one long line is cut", () => {
		expect(dockerError(`Error: ${"x".repeat(1000)}`).message.length).toBe(300);
	});
});

describe("firstErrorLine", () => {
	test("prefers an Error line, strips the daemon prefix", () => {
		expect(
			firstErrorLine(
				"Container web  Starting\nError response from daemon: driver failed\nlast",
			),
		).toBe("driver failed");
	});
	test("level=error lines of compose", () => {
		expect(
			firstErrorLine('time=x level=info msg="a"\nlevel=error msg="boom"'),
		).toBe("boom");
	});
	test("empty text still says something", () => {
		expect(firstErrorLine("")).toBe("docker failed");
	});
	test("the builder's last word, not the progress before it", () => {
		expect(
			firstErrorLine(
				[
					" Image web:1 Building",
					"#1 [internal] load build definition from Dockerfile",
					'#5 ERROR: process "/bin/sh -c false" did not complete successfully: exit code: 1',
					"------",
					" > [2/2] RUN false:",
					"------",
					"Dockerfile:2",
					"--------------------",
					"   2 | >>> RUN false",
					"--------------------",
					'failed to solve: process "/bin/sh -c false" did not complete successfully: exit code: 1',
				].join("\n"),
			),
		).toBe(
			'failed to solve: process "/bin/sh -c false" did not complete successfully: exit code: 1',
		);
	});
	test("progress lines of Compose are not the error", () => {
		expect(
			firstErrorLine(
				" Network app_default  Creating\n Network app_default  Created\n Container app-db-1  Waiting\n 4f4fb700ef54 Pull complete\ndependency failed to start: container app-db-1 is unhealthy",
			),
		).toBe("dependency failed to start: container app-db-1 is unhealthy");
		// nothing but progress: the first of it is still said
		expect(firstErrorLine(" Container web  Error\n")).toBe(
			"Container web  Error",
		);
	});
});
