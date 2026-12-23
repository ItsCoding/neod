import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	BoxConnection,
	type BoxTransport,
	connectionLink,
	createRemoteDocker,
	type DockerDriver,
	type RemoteDockerDriver,
} from "@neo/host";
import type { BoxId, CreateStackInput } from "@neo/shared";
import { type TestStacks, testStacks } from "../agent/stacks-rig.js";
import { startTestBox, type TestBox } from "../agent/test-rig.js";
import { RemoteJobs } from "../jobs/remote-jobs.js";
import type { StackBoxes } from "./boxes.js";
import {
	inlineInput,
	type StackHarness,
	stackHarness,
} from "./test-support.js";

// Two computers for the tests of stacks on another box: the stack harness as this server, and behind the connection a box:
// a mock one with the real agent (session, operations and apply job) in this process, or a real one over ssh.

export const BOX_ADDRESS = "192.168.1.60";
const BOX = "box-00000b02" as BoxId;

export const BOX_COMPOSE =
	"services:\n  web:\n    image: traefik/whoami:latest\n    volumes:\n      - ./data:/data\n";

export const boxInput = (
	name: string,
	over: Partial<CreateStackInput> = {},
): CreateStackInput =>
	inlineInput(name, { box: BOX, compose: BOX_COMPOSE, ...over });

export interface Server {
	h: StackHarness;
	remote: RemoteJobs;
}

export interface TwoServers extends Server {
	boxes: StackBoxes;
	/** The server is stopped and started again: same database, folders and units. */
	restart(): Promise<void>;
	stopServer(): Promise<void>;
}

export interface LinkOptions {
	connection: BoxConnection;
	docker: RemoteDockerDriver;
	address: string;
	runner?: { delayMs: number };
	/** The box's `/srv/stacks` when it is not the harness's own folder (a real box). */
	projects?: string;
	/** How this server reads a compose file (default: the mock's). */
	composeConfig?: DockerDriver["compose"]["config"];
}

/** This server, with the box behind `connection` as `box-2`. */
export async function serveBox(o: LinkOptions): Promise<TwoServers> {
	let dockers: StackHarness["host"]["dockers"] | undefined;
	const since = Date.now();
	const boxes: StackBoxes = {
		thisName: () => "neo-host",
		find: (id) =>
			id === BOX
				? {
						id: BOX,
						name: "box-2",
						address: o.address,
						link: o.connection.state.link,
						since,
					}
				: null,
		gone: (id) => id !== BOX,
		get docker() {
			return dockers as StackHarness["host"]["dockers"];
		},
	};
	const serve = (over?: StackHarness): Server => {
		const h = stackHarness({
			boxes,
			...(o.runner ? { runner: o.runner } : {}),
			...(over ? { over } : {}),
			...(o.projects ? { projects: o.projects } : {}),
		});
		if (!over && o.composeConfig)
			h.host.docker.compose.config = o.composeConfig;
		dockers = h.host.dockers;
		const remote = new RemoteJobs({
			db: h.db,
			jobs: h.jobs,
			boxes,
			secretsOf: (row) => h.service.env.secretValues(row),
			clock: () => h.now.value,
			pollMs: 10,
		});
		h.jobs.setFollower(remote);
		return { h, remote };
	};
	const first = serve();
	first.h.host.dockers.attach(
		BOX,
		o.docker,
		connectionLink(o.connection, "box-2"),
	);
	await first.h.jobs.startup();
	const two: TwoServers = {
		...first,
		boxes,
		async restart() {
			two.remote.stop();
			two.h.service.stop();
			await two.h.jobs.stop();
			const next = serve(two.h);
			two.h = next.h;
			two.remote = next.remote;
			// the order of app.ts: jobs, deploys, then the follower
			await next.h.jobs.startup();
			await next.h.service.settleDeploys();
			await next.h.service.settleDeletes();
			next.remote.startup();
		},
		async stopServer() {
			two.remote.stop();
			await two.h.close();
		},
	};
	return two;
}

/** A server connected to a real box over `transport`. */
export async function realBox(
	o: Omit<LinkOptions, "connection" | "docker"> & {
		transport: BoxTransport;
		release: string;
	},
): Promise<TwoServers & { connection: BoxConnection }> {
	const connection = new BoxConnection({
		name: "box-2",
		release: o.release,
		transport: o.transport,
	});
	const docker = createRemoteDocker({ connection, box: BOX, name: "box-2" });
	connection.start();
	const two = await serveBox({ ...o, connection, docker });
	return Object.assign(two, { connection });
}

export interface BoxHarness extends TwoServers {
	box: TestBox;
	stacks: TestStacks;
	close(): Promise<void>;
}

export async function boxHarness(
	o: { runner?: { delayMs: number } } = {},
): Promise<BoxHarness> {
	// the box's folder has the same path as this server's would, as on real computers
	const base = realpathSync(mkdtempSync(join(tmpdir(), "neo-box-projects-")));
	const projects = join(base, "projects");
	mkdirSync(projects);
	const stacks = testStacks({ projects });
	const box = await startTestBox({
		docker: stacks.docker,
		stacks: stacks.deps,
	});
	const two = await serveBox({
		connection: box.connection,
		docker: box.remoteDocker,
		address: BOX_ADDRESS,
		projects,
		...o,
	});
	return Object.assign(two, {
		box,
		stacks,
		async close() {
			two.remote.stop();
			await box.stop();
			stacks.stop();
			await two.h.close();
			rmSync(base, { recursive: true, force: true });
		},
	});
}
