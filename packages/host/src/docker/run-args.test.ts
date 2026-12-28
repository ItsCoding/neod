import { describe, expect, it } from "vitest";
import { createMockDocker } from "../mock/docker.js";
import { type RunArgsSpec, runOnceArgv } from "./run-args.js";

const spec: RunArgsSpec = {
	image: "local/neo-icloud:abc",
	args: [],
	mounts: [
		{
			type: "bind",
			source: "/srv/icloud/me",
			target: "/archive",
			readOnly: false,
		},
	],
	network: "bridge",
	labels: {},
};
const confined = { memoryMiB: 1024, pids: 128, cpus: 2 };

describe("a confined one-shot container", () => {
	it("has a read-only root, no capabilities, no Docker log, limits and a non-recursive bind", () => {
		const argv = runOnceArgv({ ...spec, confined }).argv.join(" ");
		for (const flag of [
			"--read-only",
			"--cap-drop=ALL",
			"--security-opt=no-new-privileges",
			"--log-driver=none",
			"--memory 1024m",
			"--memory-swap 1024m",
			"--pids-limit 128",
			"--cpus 2",
			"target=/archive,bind-recursive=disabled",
		])
			expect(argv).toContain(flag);
		expect(runOnceArgv(spec).argv.join(" ")).not.toMatch(/read-only|recursive/);
	});

	it("gets back only the rights about files it is given, and no other right exists", () => {
		const argv = runOnceArgv({
			...spec,
			confined: { ...confined, rights: ["CHOWN", "FOWNER"] },
		}).argv;
		const drop = argv.indexOf("--cap-drop=ALL");
		expect(argv.slice(drop, drop + 3)).toEqual([
			"--cap-drop=ALL",
			"--cap-add=CHOWN",
			"--cap-add=FOWNER",
		]);
		for (const right of ["SYS_ADMIN", "MKNOD", "ALL", "CHOWN --privileged", ""])
			expect(
				() =>
					runOnceArgv({
						...spec,
						confined: { ...confined, rights: [right as "CHOWN"] },
					}),
				right,
			).toThrow();
	});

	it("can join another container's network, never the host's or another namespace", () => {
		const argv = runOnceArgv({ ...spec, joinNetwork: "immich_default" }).argv;
		expect(argv[argv.indexOf("--network") + 1]).toBe("immich_default");
		for (const joinNetwork of [
			"host",
			"bridge",
			"none",
			"container:abc",
			"-x",
			"",
		])
			expect(
				() => runOnceArgv({ ...spec, joinNetwork }),
				joinNetwork,
			).toThrow();
	});

	it("is checked by the mock host as well", async () => {
		const docker = createMockDocker();
		await expect(
			docker.runOnce({
				...spec,
				confined: { ...confined, memoryMiB: 1 },
				onLine: () => {},
			}),
		).rejects.toMatchObject({ code: "INVALID" });
	});
});

describe("a container whose standard input is kept open", () => {
	it("gets -i right after run, and only then", () => {
		expect(runOnceArgv({ ...spec, stdin: true }).argv.slice(0, 3)).toEqual([
			"run",
			"-i",
			"--rm",
		]);
		expect(runOnceArgv(spec).argv).not.toContain("-i");
		expect(runOnceArgv({ ...spec, stdin: false }).argv).not.toContain("-i");
	});
});
