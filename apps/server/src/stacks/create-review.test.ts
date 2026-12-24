import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type CreateStackInput, type RiskCode, riskDetail } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
	inlineInput,
	opId,
	type StackHarness,
	stackHarness,
	waitFor,
} from "./test-support.js";

// The owner ticks the powers of a pasted compose file on the wizard's Review step, and `create` carries those ticks. A
// tick counts for what was shown with it (`code|service|detail`): when the file that would run asks for more, the deploy
// waits for the owner and nothing starts.

const service = (name: string, lines: string) =>
	`services:\n  ${name}:\n    image: busybox:1.36\n    command: sleep 3600\n${lines}`;
const HOSTNET = service("recorder", "    network_mode: host\n");
/** One bind outside the usual places as written; `DATA` moves it to another one. */
const FROM_ENV = service(
	"web",
	// the variable is not at the start: the mock resolves a relative source before it fills variables
	// biome-ignore lint/suspicious/noTemplateCurlyInString: compose syntax
	'    volumes:\n      - "/opt/${DATA-shown}:/data"\n',
);

let h: StackHarness;

beforeEach(async () => {
	h = stackHarness({ runner: { delayMs: 0 } });
	await h.jobs.startup();
});
afterEach(async () => {
	await h.close();
});

/** What the wizard sends: the ticks, and the flags the compose check showed with them. */
async function reviewed(compose: string, ...ticked: RiskCode[]) {
	const check = await h.service.validate({
		text: compose,
		source: { kind: "inline" },
	});
	return { acknowledge: ticked, riskKeys: check.riskKeys ?? [] };
}

async function created(name: string, over: Partial<CreateStackInput>) {
	const { jobId } = await h.service.create(
		inlineInput(name, { deploy: true, ...over }),
	);
	if (!jobId) throw new Error("no deploy");
	await h.jobs.ended(jobId);
	await waitFor(
		() => !h.service.busyByName().has(name),
		"the stack to be idle",
	);
	const row = h.service.store.byName(name);
	if (!row) throw new Error("not created");
	return {
		row,
		jobId,
		revision: h.service.store.revision(row.id, 1),
		containers: await h.host.docker.containers({ project: name, all: true }),
	};
}

const logOf = (jobId: string): string =>
	readFileSync(join(h.dirs.jobs, jobId, "log"), "utf8");

describe("create with the ticks of the Review step", () => {
	test("what was shown and ticked is deployed at once", async () => {
		const done = await created("recorder", {
			compose: HOSTNET,
			review: await reviewed(HOSTNET, "network_mode_host"),
		});
		expect(done.revision).toMatchObject({
			trigger: "create",
			result: "succeeded",
			risks: ["network_mode_host"],
		});
		expect(done.row.approval).toBeNull();
		expect(done.containers).toHaveLength(1);
	});

	test("a risk that was not ticked waits for the owner, and nothing starts", async () => {
		const compose = service(
			"recorder",
			"    network_mode: host\n    privileged: true\n",
		);
		const done = await created("recorder", {
			compose,
			review: await reviewed(compose, "privileged"),
		});
		expect(done.revision?.result).toBe("needs-approval");
		expect(done.containers).toEqual([]);
		// all of it waits: nothing of a deploy that did not happen is allowed already
		expect([...(done.row.approval?.details ?? [])].sort()).toEqual([
			"network_mode_host|recorder|",
			"privileged|recorder|true",
		]);
		expect(logOf(done.jobId)).toContain("recorder: Uses the host network");
		expect(logOf(done.jobId)).not.toContain("recorder: Runs privileged");

		const approved = await h.service.approve({
			name: "recorder",
			opId: opId(),
			acknowledge: ["network_mode_host", "privileged"],
			token: done.row.approval?.token ?? "",
		});
		await h.jobs.ended(approved.jobId);
		await waitFor(
			() =>
				h.service.store.revision(done.row.id, approved.rev)?.result ===
				"succeeded",
			"the approved deploy",
		);
	});

	test("a variable that makes a ticked risk ask for more waits: the code was ticked, the folder was not shown", async () => {
		const done = await created("web", {
			compose: FROM_ENV,
			env: [{ key: "DATA", value: "another", kind: "plain" }],
			review: await reviewed(FROM_ENV, "bind_outside_roots"),
		});
		expect(done.revision?.result).toBe("needs-approval");
		expect(done.containers).toEqual([]);
		expect(done.row.approval?.details).toEqual([
			`bind_outside_roots|web|${riskDetail("/opt/another", { level: "write" })}`,
		]);
		expect(logOf(done.jobId)).toContain(
			"web: Mounts a host folder outside the stack folders",
		);
	});

	test("the same file with the folder that was shown goes through", async () => {
		const done = await created("web", {
			compose: FROM_ENV,
			review: await reviewed(FROM_ENV, "bind_outside_roots"),
		});
		expect(done.revision?.result).toBe("succeeded");
	});

	test("paths below the stack's own folder compare, although the check ran in a private one", async () => {
		const compose = service(
			"web",
			"    volumes:\n      - .:/app\n      - ./site.conf:/etc/site.conf:ro\n",
		);
		const review = await reviewed(compose, "bind_outside_roots");
		expect(review.riskKeys).toEqual([
			`bind_outside_roots|web|${riskDetail("nested:(stack folder)>(stack folder)/site.conf", { level: "read" })}`,
		]);
		const done = await created("web", { compose, review });
		expect(done.revision?.result).toBe("succeeded");
	});

	test("a check that showed nothing (it was not there) allows nothing", async () => {
		const done = await created("recorder", {
			compose: HOSTNET,
			review: { acknowledge: ["network_mode_host"], riskKeys: [] },
		});
		expect(done.revision?.result).toBe("needs-approval");
		expect(done.containers).toEqual([]);
	});

	test("without ticks sent (any other client) a risky file is refused as before", async () => {
		const done = await created("recorder", { compose: HOSTNET });
		expect(done.revision).toMatchObject({
			result: "failed",
			note: expect.stringContaining("acknowledge network_mode_host"),
		});
		expect(done.row.approval).toBeNull();
		expect(done.containers).toEqual([]);
	});

	test("the ticks are for a pasted file alone: a folder's file is not allowed by them", async () => {
		const dir = join(h.dirs.base, "project");
		mkdirSync(dir);
		writeFileSync(join(dir, "compose.yaml"), HOSTNET);
		const done = await created("folder", {
			source: { kind: "directory", path: dir, composeFile: "compose.yaml" },
			compose: undefined,
			review: {
				acknowledge: ["network_mode_host"],
				riskKeys: ["network_mode_host|recorder|"],
			},
		});
		expect(done.revision?.result).toBe("needs-approval");
		expect(done.row.approval?.details).toEqual(["network_mode_host|recorder|"]);
		expect(done.containers).toEqual([]);
	});

	test("a risky folder stack waits as a git stack does, and runs once it is allowed", async () => {
		const dir = join(h.dirs.base, "project");
		mkdirSync(dir);
		writeFileSync(join(dir, "compose.yaml"), HOSTNET);
		const done = await created("folder", {
			source: { kind: "directory", path: dir, composeFile: "compose.yaml" },
			compose: undefined,
		});
		expect(done.revision?.result).toBe("needs-approval");
		expect(logOf(done.jobId)).toContain("neod did not start this stack.");
		const approve = async (acknowledge: RiskCode[]) => {
			const started = await h.service.approve({
				name: "folder",
				opId: opId(),
				acknowledge,
				token: h.service.store.byName("folder")?.approval?.token ?? "",
			});
			await h.jobs.ended(started.jobId);
			await waitFor(
				() => !h.service.busyByName().has("folder"),
				"the stack to be idle",
			);
			return h.service.store.revision(done.row.id, started.rev);
		};
		expect((await approve([]))?.note).toBe("acknowledge network_mode_host");
		expect((await approve(["network_mode_host"]))?.result).toBe("succeeded");
	});
});
