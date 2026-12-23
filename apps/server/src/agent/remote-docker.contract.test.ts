import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type ComposeProject,
	createMockDocker,
	type DockerDriver,
	type MockDocker,
} from "@neo/host";
import { afterAll } from "vitest";
import {
	type DockerContractFixture,
	runDockerContract,
} from "../../../../packages/host/src/contract/docker.contract.js";
import { MOCK_BUSYBOX } from "../../../../packages/host/src/mock/docker-seed.js";
import { startTestBox } from "./test-rig.js";

// The DockerDriver contract against box 1's RemoteDocker: every call of the agent's fixed list crosses the protocol (schemas, size
// limits, sessions) to the real agent in this process, which asks a mock host's Docker. What the agent does not offer (compose,
// creating volumes and networks) only sets the scene here and goes straight to the box's mock.

const dirs: string[] = [];
afterAll(() => {
	for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

/** The remote driver, with what it does not offer done by the box's own Docker. */
function withScene(remote: DockerDriver, box: MockDocker): DockerDriver {
	return {
		...remote,
		compose: box.compose,
		createVolume: (spec) => box.createVolume(spec),
		createNetwork: (spec) => box.createNetwork(spec),
		removeNetwork: (name) => box.removeNetwork(name),
	};
}

async function remoteFixture(): Promise<DockerContractFixture> {
	const docker = createMockDocker();
	const box = await startTestBox({ docker });
	// an answered request: the agent reads its control session, so it pushes the box's events from here on
	await box.remoteDocker.info();
	return {
		driver: withScene(box.remoteDocker, docker),
		busybox: MOCK_BUSYBOX,
		async scratchDir(name, files): Promise<ComposeProject> {
			const directory = mkdtempSync(join(tmpdir(), "neo-t-rdocker-"));
			dirs.push(directory);
			for (const [file, text] of Object.entries(files)) {
				mkdirSync(join(directory, file, ".."), { recursive: true });
				writeFileSync(join(directory, file), text);
			}
			return {
				name,
				directory,
				files: Object.keys(files)
					.filter((f) => f.endsWith(".yaml") || f.endsWith(".yml"))
					.map((f) => join(directory, f)),
				envFiles: [],
			};
		},
		registry: {
			ref: (tag) => `localhost:5000/neo-test/web:${tag}`,
			async push(tag) {
				docker.addRegistryImage(`localhost:5000/neo-test/web:${tag}`);
			},
		},
		async cleanup() {
			docker.reset();
			await box.stop();
		},
	};
}

runDockerContract(
	"remote over the agent (mock host)",
	() => remoteFixture(),
	["core", "images", "volumes", "networks", "logs", "exec"],
	// these two only exercise creating and removing networks, which no operation of the agent does
	{
		skip: [
			"create of an overlapping subnet",
			"remove of a network with containers",
		],
	},
);
