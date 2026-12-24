import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
	inlineInput,
	type StackHarness,
	stackHarness,
	waitFor,
} from "../../stacks/test-support.js";
import { stackOpsOf } from "./move.js";

// The tick the photo move gives its deploy is the owner's word for the Photos folder, and for nothing else in the file.

const bind = (dir: string) => `      - ${dir}:${dir}\n`;
const immich = (...dirs: string[]) => `services:
  immich:
    image: busybox:1.36
    volumes:
${dirs.map(bind).join("")}`;

let h: StackHarness;

beforeEach(async () => {
	h = stackHarness();
	await h.jobs.startup();
});
afterEach(async () => {
	await h.close();
});

async function deploy(compose: string) {
	await h.service.create(inlineInput("gallery", { compose }));
	const { jobId } = await stackOpsOf(h.service).deploy(
		"gallery",
		["bind_outside_roots"],
		"/opt/photos",
	);
	await h.jobs.ended(jobId);
	await waitFor(() => !h.service.busyByName().has("gallery"), "idle");
	const row = h.service.store.byName("gallery");
	return {
		row,
		revision: h.service.store.latestRevision(row?.id ?? ""),
	};
}

describe("the deploy of the photo move", () => {
	test("runs when the Photos folder is what is new", async () => {
		const done = await deploy(immich("/opt/photos"));
		expect(done.revision?.result).toBe("succeeded");
	});

	test("waits for the owner when the file asks for another folder too", async () => {
		const done = await deploy(immich("/opt/photos", "/opt/other"));
		expect(done.revision?.result).toBe("needs-approval");
		expect(done.row?.deployedRev).toBeNull();
	});
});
