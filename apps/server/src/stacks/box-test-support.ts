import { connectionLink } from "@neo/host";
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

// Two computers for the tests of stacks on another box: the stack harness as this server, and a mock box behind the real
// agent (its session, operations and apply job), reached over the real connection code with no ssh.

export const BOX_ADDRESS = "192.168.1.60";

export const BOX_COMPOSE =
	"services:\n  web:\n    image: traefik/whoami:latest\n    volumes:\n      - ./data:/data\n";

export const boxInput = (
	name: string,
	over: Partial<CreateStackInput> = {},
): CreateStackInput =>
	inlineInput(name, {
		box: "box-00000b02" as BoxId,
		compose: BOX_COMPOSE,
		...over,
	});

export interface Server {
	h: StackHarness;
	remote: RemoteJobs;
}

export interface BoxHarness extends Server {
	box: TestBox;
	stacks: TestStacks;
	boxes: StackBoxes;
	/** The server is stopped and started again: same database, folders and units. */
	restart(): Promise<void>;
	close(): Promise<void>;
}

export async function boxHarness(
	o: { runner?: { delayMs: number } } = {},
): Promise<BoxHarness> {
	let box: TestBox | undefined;
	let since = 0;
	let docker: StackHarness["host"]["dockers"] | undefined;
	const boxes: StackBoxes = {
		thisName: () => "neo-host",
		find: (id) =>
			box && id === box.id
				? {
						id: box.id,
						name: "box-2",
						address: BOX_ADDRESS,
						link: box.connection.state.link,
						since,
					}
				: null,
		get docker() {
			return docker as StackHarness["host"]["dockers"];
		},
	};
	const serve = (over?: StackHarness): Server => {
		const h = stackHarness({
			boxes,
			...(o.runner ? { runner: o.runner } : {}),
			...(over ? { over } : {}),
		});
		docker = h.host.dockers;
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
	const stacks = testStacks({ projects: first.h.dirs.projects });
	box = await startTestBox({ docker: stacks.docker, stacks: stacks.deps });
	since = first.h.now.value;
	first.h.host.dockers.attach(
		box.id,
		box.remoteDocker,
		connectionLink(box.connection, "box-2"),
	);
	await first.h.jobs.startup();
	const harness: BoxHarness = {
		...first,
		box,
		stacks,
		boxes,
		async restart() {
			harness.remote.stop();
			harness.h.service.stop();
			await harness.h.jobs.stop();
			const next = serve(harness.h);
			harness.h = next.h;
			harness.remote = next.remote;
			// the order of app.ts: jobs, deploys, then the follower
			await next.h.jobs.startup();
			await next.h.service.settleDeploys();
			next.remote.startup();
		},
		async close() {
			harness.remote.stop();
			await box?.stop();
			stacks.stop();
			await harness.h.close();
		},
	};
	return harness;
}
