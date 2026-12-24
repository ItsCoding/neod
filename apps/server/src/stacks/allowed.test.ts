import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { RiskCode } from "@neo/shared";
import { splitRiskKey } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { StackFiles } from "./files-snapshot.js";
import {
	inlineInput,
	opId,
	type StackHarness,
	shownBy,
	stackHarness,
	waitFor,
} from "./test-support.js";

// What a stack was allowed stays allowed: the owner is asked for what a change adds, and the deploy then runs with
// exactly the two together.

const web = (lines = "", name = "web") =>
	`  ${name}:\n    image: busybox:1.36\n    command: sleep 3600\n${lines}`;
const PRIVILEGED = "    privileged: true\n";
const PID = "    pid: host\n";
const file = (...services: string[]) => `services:\n${services.join("")}`;

let h: StackHarness;

beforeEach(async () => {
	h = stackHarness();
	await h.jobs.startup();
});
afterEach(async () => {
	await h.close();
});

const rowOf = (name: string) => {
	const row = h.service.store.byName(name);
	if (!row) throw new Error(`no stack ${name}`);
	return row;
};

async function over(name: string, jobId: string) {
	await h.jobs.ended(jobId);
	await waitFor(() => !h.service.busyByName().has(name), "the stack is idle");
}

/** The result of a deploy: its revision and what the job said. */
async function ended(name: string, started: { jobId: string; rev: number }) {
	await over(name, started.jobId);
	return {
		revision: h.service.store.revision(rowOf(name).id, started.rev),
		message: h.jobs.get(started.jobId)?.message,
	};
}

const create = (name: string, compose: string) =>
	h.service.create(inlineInput(name, { compose }));

const deploy = async (name: string, ...acknowledge: RiskCode[]) =>
	ended(
		name,
		await h.service.deploy({
			name,
			opId: opId(),
			acknowledge,
			shown: await shownBy(h.service, name),
		}),
	);

async function auto(name: string) {
	await h.service.requestAutoDeploy(name, "webhook");
	const last = h.service.store.latestRevision(rowOf(name).id);
	await over(name, last?.jobId ?? "");
	return h.service.store.revision(rowOf(name).id, last?.rev ?? -1);
}

const waiting = (name: string) => rowOf(name).approval;

const approve = async (name: string, ...acknowledge: RiskCode[]) =>
	ended(
		name,
		await h.service.approve({
			name,
			opId: opId(),
			acknowledge,
			token: waiting(name)?.token ?? "",
		}),
	);

async function save(name: string, text: string) {
	const current = await h.service.composeGet(name);
	await h.service.composeSave({ name, text, baseSha256: current.sha256 });
}

const settings = (keys: string[] | undefined) =>
	(keys ?? []).map((k) => splitRiskKey(k).base).sort();

/** A stack that runs privileged, as the owner allowed it. */
async function allowed(name = "app", compose = file(web(PRIVILEGED))) {
	await create(name, compose);
	expect((await deploy(name, "privileged")).revision?.result).toBe("succeeded");
}

describe("a change adds a setting to an allowed one", () => {
	beforeEach(async () => {
		await allowed();
		await save("app", file(web(PRIVILEGED + PID)));
	});

	test("the approval asks for the new one only, says what is allowed, and deploys with both", async () => {
		expect((await auto("app"))?.result).toBe("needs-approval");
		expect(waiting("app")?.risks).toEqual(["pid_host"]);
		expect(waiting("app")?.details).toEqual(["pid_host|web|"]);
		expect(waiting("app")?.allowed).toEqual(["privileged|web|true"]);

		const done = await approve("app", "pid_host");
		expect(done.revision?.result).toBe("succeeded");
		expect(done.revision?.riskKeys).toEqual([
			"privileged|web|true",
			"pid_host|web|",
		]);
		expect(waiting("app")).toBeNull();
	});

	test("an approval without the new tick deploys nothing, whatever else is ticked", async () => {
		await auto("app");
		for (const ticks of [[], ["privileged"]] as RiskCode[][]) {
			const done = await approve("app", ...ticks);
			expect(done.message).toBe("acknowledge pid_host");
			expect(done.revision?.result).toBe("failed");
		}
		expect(rowOf("app").deployedRev).toBe(1);
		expect(waiting("app")).not.toBeNull();
	});

	test("a deploy by hand asks for the new tick only", async () => {
		expect((await deploy("app")).message).toBe("acknowledge pid_host");
		expect((await deploy("app", "pid_host")).revision?.result).toBe(
			"succeeded",
		);
		// and then nothing at all for the same file
		expect((await deploy("app")).revision?.result).toBe("succeeded");
	});

	test("the check of the editor says which of the settings are allowed already", async () => {
		const check = await h.service.validate({
			name: "app",
			text: file(web(PRIVILEGED + PID)),
		});
		expect(check.riskKeys).toEqual(["privileged|web|true", "pid_host|web|"]);
		expect(check.allowed).toEqual(["privileged|web|true"]);
	});
});

describe("what was allowed counts for that stack and that setting only", () => {
	test("another service is asked for", async () => {
		await allowed();
		await save("app", file(web(PRIVILEGED), web(PRIVILEGED, "helper")));
		expect((await deploy("app")).message).toBe("acknowledge privileged");
		expect((await auto("app"))?.result).toBe("needs-approval");
		expect(waiting("app")?.details).toEqual(["privileged|helper|true"]);
	});

	test("another stack is asked for", async () => {
		await allowed();
		await create("other", file(web(PRIVILEGED)));
		expect((await deploy("other")).message).toBe("acknowledge privileged");
	});

	test("a setting that was taken out is asked for again", async () => {
		await allowed();
		await save("app", file(web()));
		await deploy("app");
		await save("app", file(web(PRIVILEGED)));
		expect((await deploy("app")).message).toBe("acknowledge privileged");
		expect((await auto("app"))?.result).toBe("needs-approval");
	});

	test("a mount that becomes writable is asked for, also by an automatic deploy", async () => {
		const mount = (mode: string) =>
			file(web(`    volumes:\n      - "/opt/tapes:/data${mode}"\n`));
		await create("app", mount(":ro"));
		await deploy("app", "bind_outside_roots");
		await save("app", mount(""));
		expect((await deploy("app")).message).toBe(
			"acknowledge bind_outside_roots",
		);
		expect((await auto("app"))?.result).toBe("needs-approval");
		expect(settings(waiting("app")?.details)).toEqual([
			"bind_outside_roots|web|/opt/tapes",
		]);
		expect(waiting("app")?.allowed).toEqual([]);
	});
});

const DATA = (dir: string) => [
	{ key: "DATA", value: dir, kind: "secret" as const },
];
/** The variable is not at the start: the mock resolves a relative source before it fills variables. */
const FROM_SECRET = file(
	// biome-ignore lint/suspicious/noTemplateCurlyInString: compose syntax
	web('    volumes:\n      - "/opt/${DATA}:/data"\n'),
);

describe("rollback", () => {
	test("runs what that revision was allowed, without asking", async () => {
		await allowed();
		await save("app", file(web()));
		await deploy("app");
		const done = await ended(
			"app",
			await h.service.rollback({ name: "app", rev: 1, opId: opId() }),
		);
		expect(done.revision).toMatchObject({
			result: "succeeded",
			risks: ["privileged"],
		});
	});

	test("that would mount another folder waits, and the approval deploys that revision", async () => {
		await create("app", FROM_SECRET);
		h.service.env.setMany("app", DATA("one"));
		await deploy("app", "bind_outside_roots");
		await save("app", file(web()));
		writeFileSync(
			join(h.service.layoutOf(rowOf("app")).projectDir, "added.txt"),
			"after r1",
		);
		await deploy("app");
		h.service.env.setMany("app", DATA("two"));

		const back = await ended(
			"app",
			await h.service.rollback({ name: "app", rev: 1, opId: opId() }),
		);
		expect(back.revision?.result).toBe("needs-approval");
		expect(rowOf("app").deployedRev).toBe(2);
		// I-8: the restore ran before the gate; while the rollback waits, the folder is r2's again
		const folder = h.service.layoutOf(rowOf("app")).projectDir;
		expect(readFileSync(join(folder, "added.txt"), "utf8")).toBe("after r1");
		expect(readFileSync(join(folder, "compose.yaml"), "utf8")).toBe(
			file(web()),
		);
		expect(
			h.jobs.logLines(back.revision?.jobId ?? "", 0, 500, true).lines,
		).toContainEqual(
			expect.stringContaining(
				"The files in the stack's folder are put back as they were",
			),
		);
		expect(settings(waiting("app")?.details)).toEqual([
			"bind_outside_roots|web|/opt/two",
		]);
		expect((await approve("app")).message).toBe(
			"acknowledge bind_outside_roots",
		);
		const done = await approve("app", "bind_outside_roots");
		expect(done.revision).toMatchObject({
			result: "succeeded",
			trigger: "rollback",
			composeText: FROM_SECRET,
		});
		expect(existsSync(join(folder, "added.txt"))).toBe(false);
	});
});

test("a waiting rollback says with the approval that the files could not be put back", async () => {
	h.jobDeps.files = new (class extends StackFiles {
		override undo(): Promise<void> {
			return Promise.reject(new Error("no space left"));
		}
	})({ stateRoot: h.dirs.state, clock: () => h.now.value });
	await create("app", FROM_SECRET);
	h.service.env.setMany("app", DATA("one"));
	await deploy("app", "bind_outside_roots");
	await save("app", file(web()));
	writeFileSync(
		join(h.service.layoutOf(rowOf("app")).projectDir, "added.txt"),
		"after r1",
	);
	await deploy("app");
	h.service.env.setMany("app", DATA("two"));
	const back = await ended(
		"app",
		await h.service.rollback({ name: "app", rev: 1, opId: opId() }),
	);
	const told = /could not be put back .*\(no space left\)/;
	expect(back.revision?.result).toBe("needs-approval");
	expect(back.revision?.note).toMatch(/^needs approval: bind_outside_roots; /);
	expect(back.revision?.note).toMatch(told);
	expect((await h.service.get("app"))?.approval?.note).toMatch(told);
});

describe("an image update that waits", () => {
	test("is approved as the deployed revision, not as the file being edited", async () => {
		await create("app", FROM_SECRET);
		h.service.env.setMany("app", DATA("one"));
		await deploy("app", "bind_outside_roots");
		h.service.env.setMany("app", DATA("two"));
		await ended("app", await h.service.deployImageUpdate("app"));
		await save("app", file(web(PRIVILEGED)));

		const done = await approve("app", "bind_outside_roots");
		expect(done.revision).toMatchObject({
			result: "succeeded",
			composeText: FROM_SECRET,
		});
	});
});

describe("a waiting approval whose file changed", () => {
	test("is replaced by what is there now, to be looked at again", async () => {
		await allowed();
		await save("app", file(web(PRIVILEGED + PID)));
		await auto("app");
		const seen = waiting("app")?.token;
		await save("app", file(web(`${PRIVILEGED}${PID}    ipc: host\n`)));

		const stale = await approve("app", "pid_host", "ipc_host");
		expect(stale.message).toContain("changed since you looked");
		expect(rowOf("app").deployedRev).toBe(1);
		expect(waiting("app")?.token).not.toBe(seen);
		expect(waiting("app")?.risks).toEqual(["pid_host", "ipc_host"]);
		expect(
			(await approve("app", "pid_host", "ipc_host")).revision?.result,
		).toBe("succeeded");
	});
});

// Rows as neod wrote them before a key said how a setting is used (taken from a deploy of this file by that code).
const OLD = `services:
  web:
    image: busybox:1.36
    command: sleep 3600
    logging:
      driver: syslog
      options:
        syslog-address: udp://192.168.1.9:514
    models:
      llm: {}
    networks: [lan]
    volumes:
      - /opt/tapes:/data
      - /opt/shown:/shown:ro
      - cloud:/cloud
      - /run/docker.sock:/run/docker.sock
  helper:
    image: busybox:1.36
    command: sleep 3600
    volumes_from:
      - web
    network_mode: "service:web"
volumes:
  cloud:
    driver: rclone
    driver_opts:
      remote: one
networks:
  lan:
    driver: macvlan
    driver_opts:
      parent: eth0
`;
const OLD_KEYS = [
	"bind_outside_roots|web|/opt/tapes",
	"bind_outside_roots|web|/opt/shown",
	"docker_socket|web|/run/docker.sock",
	"bind_outside_roots|web|/run/docker.sock",
	"unreviewed_option|web|models",
	"network_driver|web|logging=syslog:syslog-address=udp://192.168.1.9:514",
	"volume_mount|(project)|cloud:driver=rclone",
	"network_driver|(project)|lan:driver=macvlan",
	"network_driver|(project)|lan:opts=parent",
];

describe("approvals of an older neod", () => {
	beforeEach(async () => {
		await create("old", OLD);
		const done = await deploy(
			"old",
			"bind_outside_roots",
			"docker_socket",
			"network_driver",
			"volume_mount",
			"unreviewed_option",
		);
		expect(done.revision?.result).toBe("succeeded");
		h.service.store.updateRevision(rowOf("old").id, 1, { riskKeys: OLD_KEYS });
	});

	test("an unchanged stack deploys without asking, by hand and by itself", async () => {
		const check = await h.service.validate({ name: "old", text: OLD });
		expect(check.allowed).toEqual(check.riskKeys);
		expect((await deploy("old")).revision?.result).toBe("succeeded");
		h.service.store.updateRevision(rowOf("old").id, 2, { riskKeys: OLD_KEYS });
		expect((await auto("old"))?.result).toBe("succeeded");
		expect(waiting("old")).toBeNull();
	});

	test.each([
		[
			"a read-only mount becomes writable",
			["/opt/shown:/shown:ro", "/opt/shown:/shown"],
			[
				"bind_outside_roots|helper|/opt/shown",
				"bind_outside_roots|web|/opt/shown",
			],
		],
		[
			"an option of the volume driver changes",
			["remote: one", "remote: two"],
			[
				"volume_mount|(project)|cloud:driver=rclone",
				"volume_mount|(project)|cloud:driver=rclone",
			],
		],
		[
			"the network gets another interface",
			["parent: eth0", "parent: eth1"],
			[
				"network_driver|(project)|lan:driver=macvlan",
				"network_driver|(project)|lan:driver=macvlan",
				"network_driver|(project)|lan:opts=parent",
				"network_driver|(project)|lan:opts=parent",
			],
		],
		[
			"a third service takes the volumes",
			[
				"volumes:\n  cloud:",
				"  third:\n    image: busybox:1.36\n    volumes_from: [web]\nvolumes:\n  cloud:",
			],
			[
				"bind_outside_roots|third|/opt/shown",
				"bind_outside_roots|third|/opt/tapes",
				"bind_outside_roots|third|/run/docker.sock",
				"docker_socket|third|/run/docker.sock",
				"volume_mount|(project)|cloud:driver=rclone",
			],
		],
	] as const)("asks when %s", async (_what, [from, to], expected) => {
		await save("old", OLD.replace(from, to));
		expect((await auto("old"))?.result).toBe("needs-approval");
		expect(settings(waiting("old")?.details)).toEqual(expected);
	});
});

describe("a rollback to a revision of an older neod", () => {
	const CLOUD = (remote: string) =>
		`${web("    volumes:\n      - cloud:/cloud\n")}volumes:\n  cloud:\n    driver: rclone\n    driver_opts:\n      remote: ${remote}\n`;
	const remote = (value: string) =>
		h.service.env.setMany("app", [{ key: "REMOTE", value, kind: "secret" }]);

	/** r1 as an older neod recorded it, r2 without the volume (so only r1 can allow it again). */
	async function twoRevisions(compose: string) {
		await create("app", file(compose));
		remote("one");
		await deploy("app", "volume_mount");
		h.service.store.updateRevision(rowOf("app").id, 1, {
			riskKeys: ["volume_mount|(project)|cloud:driver=rclone"],
		});
		await save("app", file(web()));
		await deploy("app");
	}
	const back = async () =>
		ended(
			"app",
			await h.service.rollback({ name: "app", rev: 1, opId: opId() }),
		);

	test("runs without asking when the file alone says what was allowed", async () => {
		await twoRevisions(CLOUD("one"));
		expect((await back()).revision?.result).toBe("succeeded");
	});

	test("waits when a secret decides the setting: its value of back then is not kept", async () => {
		// biome-ignore lint/suspicious/noTemplateCurlyInString: compose syntax
		await twoRevisions(CLOUD("${REMOTE}"));
		remote("two");
		expect((await back()).revision?.result).toBe("needs-approval");
		expect(settings(waiting("app")?.details)).toEqual([
			"volume_mount|(project)|cloud:driver=rclone",
		]);
	});
});

describe("an approval the file no longer needs", () => {
	test("says that nothing needs approval, and leaves none", async () => {
		await allowed();
		await save("app", file(web(PRIVILEGED + PID)));
		await auto("app");
		const token = waiting("app")?.token ?? "";
		await save("app", file(web(PRIVILEGED)));
		const done = await ended(
			"app",
			await h.service.approve({
				name: "app",
				opId: opId(),
				acknowledge: ["pid_host"],
				token,
			}),
		);
		expect(done.message).toBe(
			"nothing in this revision needs your approval any more; deploy it",
		);
		expect(waiting("app")).toBeNull();
	});
});

describe("a tick counts for what the dialog showed", () => {
	const bind = (dir: string) => `    volumes: ["${dir}:/data"]\n`;
	const SHOWN = file(web(bind("/opt/shown")));
	const OTHER = file(web(bind("/opt/never-shown")));

	const keysOf = async (text: string) =>
		(await h.service.validate({ name: "app", text })).riskKeys ?? [];
	const ticked = async (shown?: string[]) =>
		ended(
			"app",
			await h.service.deploy({
				name: "app",
				opId: opId(),
				acknowledge: ["bind_outside_roots"],
				...(shown ? { shown } : {}),
			}),
		);

	beforeEach(async () => {
		await create("app", SHOWN);
	});

	test("a draft that changed after the check waits with the new setting", async () => {
		const shown = await keysOf(SHOWN);
		await save("app", OTHER);
		expect((await ticked(shown)).revision?.result).toBe("needs-approval");
		expect(rowOf("app").deployedRev).toBeNull();
		expect(settings(waiting("app")?.details)).toEqual([
			"bind_outside_roots|web|/opt/never-shown",
		]);
	});

	test("a deploy that names nothing as shown waits too", async () => {
		expect((await ticked()).revision?.result).toBe("needs-approval");
		expect(rowOf("app").deployedRev).toBeNull();
	});

	test("what was shown and ticked deploys", async () => {
		expect((await ticked(await keysOf(SHOWN))).revision?.result).toBe(
			"succeeded",
		);
	});
});
