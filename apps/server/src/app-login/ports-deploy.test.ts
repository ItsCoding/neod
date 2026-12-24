import type { RouteOwner } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import type { StackRow } from "../stacks/store.js";
import {
	inlineInput,
	opId,
	SIMPLE_COMPOSE,
	type StackHarness,
	shownBy,
	stackHarness,
	waitFor,
} from "../stacks/test-support.js";
import { directPorts } from "./ports.js";

// The rows here are the ones a deploy writes: a revision gets its override text before the containers are touched.

let h: StackHarness;
beforeEach(() => {
	h = stackHarness();
});
afterEach(async () => {
	await h.close();
});

async function over(jobId: string): Promise<void> {
	await h.jobs.ended(jobId);
	await waitFor(
		() => !h.service.busyByName().has(h.jobs.get(jobId)?.target ?? ""),
		"the stack to be idle",
	);
}

async function deploy(name: string): Promise<void> {
	const { jobId } = await h.service.deploy({
		name,
		opId: opId(),
		acknowledge: [],
		shown: await shownBy(h.service, name),
	});
	await over(jobId);
}

async function made(): Promise<{ row: StackRow; owner: RouteOwner }> {
	await h.service.create(inlineInput("web", { compose: SIMPLE_COMPOSE }));
	const row = h.service.store.byName("web") as StackRow;
	await deploy("web");
	return { row, owner: { kind: "stack", id: row.id } };
}

const directPort = (row: StackRow, on: boolean) =>
	h.service.store.update(
		row.id,
		{
			direct: on
				? { service: "web", containerPort: 80, hostPort: 18080 }
				: null,
		},
		h.now.value,
	);

describe("the ports of a stack whose deploy runs or did not finish", () => {
	test("are those of the file it applies: a port switched off meanwhile still counts", async () => {
		const { row, owner } = await made();
		directPort(row, true);
		const compose = h.host.docker.compose;
		const up = compose.up.bind(compose);
		let release = () => {};
		const gate = new Promise<void>((r) => {
			release = r;
		});
		let reached = false;
		compose.up = async (...args: Parameters<typeof up>) => {
			reached = true;
			await gate;
			return up(...args);
		};
		const { jobId } = await h.service.deploy({
			name: "web",
			opId: opId(),
			acknowledge: [],
			shown: await shownBy(h.service, "web"),
		});
		await waitFor(() => reached, "the deploy to reach up");
		directPort(row, false);
		expect(h.service.store.revision(row.id, 2)?.result).toBe("running");
		expect(directPorts(h.db, owner)).toEqual({ seen: true, ports: [18080] });
		release();
		await over(jobId);
	});

	test("are known after a pull that failed, so an app without a port is not held", async () => {
		const { row, owner } = await made();
		h.host.docker.compose.pull = async () => {
			throw new Error("manifest unknown");
		};
		await deploy("web");
		expect(h.service.store.revision(row.id, 2)?.result).toBe("failed");
		expect(directPorts(h.db, owner)).toEqual({ seen: true, ports: [] });
	});

	test("are those of the file a failed deploy applied; a row without one, as releases before wrote it, is unknown", async () => {
		const { row, owner } = await made();
		expect(directPorts(h.db, owner)).toEqual({ seen: true, ports: [] });

		// the port is switched on, the deploy fails at `up` (containers may already run), the port is switched off
		directPort(row, true);
		const compose = h.host.docker.compose;
		const up = compose.up.bind(compose);
		compose.up = async () => {
			throw new Error("a service did not become healthy");
		};
		await deploy("web");
		expect(h.service.store.revision(row.id, 2)?.result).toBe("failed");
		directPort(row, false);
		expect(directPorts(h.db, owner)).toEqual({ seen: true, ports: [18080] });
		// a release before this one left a failed deploy without its file
		h.service.store.updateRevision(row.id, 2, { overrideText: null });
		expect(directPorts(h.db, owner)).toEqual({ seen: false });

		compose.up = up;
		await deploy("web");
		expect(directPorts(h.db, owner)).toEqual({ seen: true, ports: [] });
	});

	test("stay known when the deploy stopped to wait for an approval: it started nothing", async () => {
		const { row, owner } = await made();
		const current = await h.service.composeGet("web");
		await h.service.composeSave({
			name: "web",
			text: `${SIMPLE_COMPOSE}    privileged: true\n`,
			baseSha256: current.sha256,
		} as never);
		// saving alone makes no revision
		expect(h.service.store.maxRev(row.id)).toBe(1);
		expect(await h.service.requestAutoDeploy("web", "poll")).toBe("started");
		await over(h.service.store.latestRevision(row.id)?.jobId ?? "");
		expect(h.service.store.revision(row.id, 2)?.result).toBe("needs-approval");
		expect(directPorts(h.db, owner)).toEqual({ seen: true, ports: [] });
	});
});
