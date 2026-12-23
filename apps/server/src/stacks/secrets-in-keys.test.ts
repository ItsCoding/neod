import { randomBytes } from "node:crypto";
import type { ComposeModel } from "@neo/host";
import { type RiskCode, splitRiskKey } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { openDb } from "../db/open.js";
import { SecretStore } from "../secrets/store.js";
import {
	approvalToken,
	codesOf,
	DEFAULT_POLICY,
	newRisks,
	riskFlags,
	riskKey,
} from "./risk.js";
import { serverSeal } from "./seal.js";
import {
	leaks,
	PLANTED,
	PLANTED_COMPOSE,
	VARIABLE,
} from "./secrets-test-support.js";
import {
	inlineInput,
	opId,
	type StackHarness,
	shownBy,
	stackHarness,
	waitFor,
} from "./test-support.js";

// No password of a stack file reaches a key, the browser, a log, the audit or a job: not spelled out, and not as a
// hash that a guess could be tried against.

const ALL: RiskCode[] = [
	"bind_outside_roots",
	"devices",
	"network_driver",
	"volume_mount",
	"unreviewed_option",
];
const CHANGED = "Qw8changedPw51zz";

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

async function over(jobId: string) {
	await h.jobs.ended(jobId);
	await waitFor(() => !h.service.busyByName().has("app"), "the stack is idle");
}

const create = (compose: string, secret = VARIABLE) =>
	h.service.create(
		inlineInput("app", {
			compose,
			env: [{ key: "DB", kind: "secret", value: secret }],
		}),
	);

async function auto() {
	await h.service.requestAutoDeploy("app", "webhook");
	const last = h.service.store.latestRevision(rowOf("app").id);
	await over(last?.jobId ?? "");
	return h.service.store.revision(rowOf("app").id, last?.rev ?? -1);
}

async function deploy(...acknowledge: RiskCode[]) {
	const started = await h.service.deploy({
		name: "app",
		opId: opId(),
		acknowledge,
		shown: await shownBy(h.service, "app"),
	});
	await over(started.jobId);
	return h.service.store.revision(rowOf("app").id, started.rev);
}

async function approve(token: string, acknowledge: RiskCode[]) {
	const started = await h.service.approve({
		name: "app",
		opId: opId(),
		acknowledge,
		token,
	});
	await over(started.jobId);
	return {
		revision: h.service.store.revision(rowOf("app").id, started.rev),
		message: h.jobs.get(started.jobId)?.message,
	};
}

async function save(text: string) {
	const current = await h.service.composeGet("app");
	await h.service.composeSave({
		name: "app",
		text,
		baseSha256: current.sha256,
	});
}

const rows = (sql: string) => JSON.stringify(h.db.$client.prepare(sql).all());

/** All that the browser can be given, and all that is written down about deploys; the stack's own file is not asked. */
async function said(): Promise<string> {
	const jobs = h.jobs.list();
	return JSON.stringify({
		list: await h.service.list(),
		detail: await h.service.get("app"),
		revisions: await h.service.revisions("app", 20),
		jobs,
		logs: jobs.map((j) => h.jobs.logLines(j.id, 0, 5000, true)),
		approval: rows("select approval from stack"),
		keys: rows("select risks, note from stack_revision"),
		audit: rows("select * from audit"),
	});
}

describe("a password anywhere in the file", () => {
	test("is in no key, view, log, job or audit row, from the check to the deploy", async () => {
		await create(PLANTED_COMPOSE);
		const check = await h.service.validate({
			name: "app",
			text: PLANTED_COMPOSE,
		});
		expect(check.ok).toBe(true);
		expect(leaks(JSON.stringify(check))).toEqual([]);

		expect((await auto())?.result).toBe("needs-approval");
		expect(leaks(await said())).toEqual([]);
		const waiting = rowOf("app").approval;
		expect(waiting?.details).toEqual(check.riskKeys);
		// the option is named, its value is not
		const shown = waiting?.details.join("\n") ?? "";
		for (const part of [
			"password=[redacted],vers=3.0",
			'"device":"//[redacted]@192.168.1.9/share"',
			"pass=[redacted],,[redacted]",
			"loki-url=http://[redacted]@192.168.1.9:3100/[redacted]",
			"splunk-url=https://192.168.1.9:8088/[redacted]",
			'"options":{"password":"[redacted]"}',
			"/opt/tapes/[redacted]",
		])
			expect(shown).toContain(part);

		const done = await approve(waiting?.token ?? "", ALL);
		expect(done.revision?.result).toBe("succeeded");
		expect(leaks(await said())).toEqual([]);
		expect(leaks(JSON.stringify(done.revision?.riskKeys))).toEqual([]);
		// and unchanged it is not asked again
		expect((await auto())?.result).toBe("succeeded");
	});

	test.each([
		["a mount option", `password=${PLANTED},vers`, `password=${CHANGED},vers`],
		["a share's address", `//user:${PLANTED}@`, `//user:${CHANGED}@`],
		["a log address", `?token=${PLANTED}`, `?token=${CHANGED}`],
		["a log option", `splunk-token: ${PLANTED}`, `splunk-token: ${CHANGED}`],
		[
			"a driver option of a device",
			`options: { token: ${PLANTED} }`,
			`options: { token: ${CHANGED} }`,
		],
	])("that changes in %s asks again, still unsaid", async (_what, from, to) => {
		await create(PLANTED_COMPOSE);
		expect((await deploy(...ALL))?.result).toBe("succeeded");
		await save(PLANTED_COMPOSE.replace(from, to));
		expect((await auto())?.result).toBe("needs-approval");
		expect(leaks(await said(), CHANGED)).toEqual([]);
	});

	test("that is a secret variable asks again when the variable changes", async () => {
		await create(PLANTED_COMPOSE);
		expect((await deploy(...ALL))?.result).toBe("succeeded");
		h.service.env.setMany("app", [
			{ key: "DB", kind: "secret", value: CHANGED },
		]);
		expect((await auto())?.result).toBe("needs-approval");
		expect(leaks(await said(), CHANGED)).toEqual([]);
	});
});

describe("the hashes in a key", () => {
	const model: ComposeModel = {
		name: "app",
		services: { web: { image: "busybox", volumes: ["cloud:/cloud"] } },
		volumes: { cloud: { driver: "rclone", driver_opts: { pass: PLANTED } } },
	} as unknown as ComposeModel;
	const keys = (dataKey: Buffer) =>
		riskFlags(
			model,
			"/srv/stacks/app",
			DEFAULT_POLICY,
			undefined,
			[],
			[],
			serverSeal(new SecretStore(openDb(":memory:"), dataKey), []),
		).map(riskKey);

	test("are made with this server's key: another key, another hash, and nothing is allowed by the old one", () => {
		const mine = randomBytes(32);
		expect(keys(mine)).toEqual(keys(mine));
		const other = keys(randomBytes(32));
		expect(splitRiskKey(other[0] as string).more?.hash).not.toBe(
			splitRiskKey(keys(mine)[0] as string).more?.hash,
		);
		expect(newRisks(other, keys(mine))).toEqual(other);
	});

	test("cannot be made without a data key, and nothing is deployed then", async () => {
		await h.close();
		h = stackHarness({ key: null });
		await h.jobs.startup();
		await h.service.create(
			inlineInput("app", {
				compose:
					"services:\n  web:\n    image: busybox:1.36\n    volumes:\n      - cloud:/cloud\nvolumes:\n  cloud:\n    driver: rclone\n",
			}),
		);
		const started = await h.service.deploy({
			name: "app",
			opId: opId(),
			acknowledge: ["volume_mount"],
		});
		await over(started.jobId);
		expect(h.jobs.get(started.jobId)?.message).toContain("secret key");
		expect(h.service.store.revision(rowOf("app").id, started.rev)?.result).toBe(
			"failed",
		);
		expect(rowOf("app").deployedRev).toBeNull();
	});
});

// Rows as neod wrote them while a key spelled the options of a network volume and the addresses of a log driver.
const OLD = `services:
  web:
    image: busybox:1.36
    command: sleep 3600
    logging:
      driver: syslog
      options:
        syslog-address: tcp://logger:${PLANTED}@192.168.1.9:514
    volumes:
      - share:/share
volumes:
  share:
    driver_opts:
      type: cifs
      o: addr=192.168.1.9,password=${PLANTED}
      device: //192.168.1.9/share
`;
const OLD_KEYS = [
	`network_driver|web|logging=syslog:syslog-address=tcp://logger:${PLANTED}@192.168.1.9:514`,
	// Compose writes the options of a volume in the order of their names
	`volume_mount|(project)|share:{"device":"//192.168.1.9/share","o":"addr=192.168.1.9,password=${PLANTED}","type":"cifs"}`,
];
const OLD_TICKS = codesOf(OLD_KEYS);

/** The waiting row of an older neod: no `allowed`, and a token over the keys as it spelled them. */
function writeOldApproval(commit: string | null, sha256: string) {
	const approval = {
		commit,
		risks: OLD_TICKS,
		details: OLD_KEYS,
		token: approvalToken(commit, sha256, OLD_KEYS),
		at: h.now.value,
	};
	h.db.$client
		.prepare("update stack set approval = ? where name = 'app'")
		.run(JSON.stringify(approval));
	return approval;
}

const sha = async () => (await h.service.composeGet("app")).sha256;

describe("what an older neod stored", () => {
	async function deployedByIt() {
		await create(OLD);
		expect((await deploy(...OLD_TICKS))?.result).toBe("succeeded");
		h.service.store.updateRevision(rowOf("app").id, 1, { riskKeys: OLD_KEYS });
		h.db.$client
			.prepare("update stack_revision set risks = ?")
			.run(JSON.stringify(OLD_KEYS));
	}

	test("is read without the password", async () => {
		await deployedByIt();
		const revision = h.service.store.revision(rowOf("app").id, 1);
		expect(leaks(JSON.stringify(revision?.riskKeys))).toEqual([]);
		writeOldApproval(null, await sha());
		expect(leaks(JSON.stringify(await h.service.get("app")))).toEqual([]);
		expect(leaks(JSON.stringify(rowOf("app").approval))).toEqual([]);
	});

	test("still allows the unchanged stack, which what runs vouches for", async () => {
		await deployedByIt();
		expect((await auto())?.result).toBe("succeeded");
		expect(rowOf("app").approval).toBeNull();
	});

	test("does not allow another password", async () => {
		await deployedByIt();
		await save(OLD.replace(`password=${PLANTED}`, `password=${CHANGED}`));
		expect((await auto())?.result).toBe("needs-approval");
		// (the rows of that neod stay as they are in the database; what is read from them is what counts)
		expect(
			leaks(
				JSON.stringify([
					await h.service.get("app"),
					h.jobs.list(),
					h.jobs.list().map((j) => h.jobs.logLines(j.id, 0, 5000, true)),
					rows("select approval from stack"),
					rows("select * from audit"),
				]),
				CHANGED,
			),
		).toEqual([]);
	});

	test("an approval that was open is looked at once more, then deploys what was shown", async () => {
		await create(OLD);
		const old = writeOldApproval(null, await sha());
		const shown = (await h.service.get("app"))?.approval;
		expect(leaks(JSON.stringify(shown))).toEqual([]);
		// the token it stored is a hash over the password: it is not given out
		expect(shown?.token).not.toBe(old.token);

		const first = await approve(shown?.token ?? "", OLD_TICKS);
		expect(first.revision?.result).toBe("failed");
		expect(first.message).toContain("review it again");
		expect(rowOf("app").deployedRev).toBeNull();

		const again = (await h.service.get("app"))?.approval;
		const second = await approve(
			again?.token ?? "",
			codesOf(again?.details ?? []),
		);
		expect(second.revision?.result).toBe("succeeded");
		expect(second.revision?.composeSha256).toBe(await sha());
		expect(rowOf("app").approval).toBeNull();
		expect(leaks(await said())).toEqual([]);
	});

	test("an open approval without a password is approved as it is, and only for the file that was shown", async () => {
		const compose =
			"services:\n  web:\n    image: busybox:1.36\n    command: sleep 3600\n    privileged: true\n";
		await create(compose);
		const keys = ["privileged|web|true"];
		const old = async () => ({
			commit: null,
			risks: ["privileged"],
			details: keys,
			token: approvalToken(null, await sha(), keys),
			at: h.now.value,
		});
		const write = async () =>
			h.db.$client
				.prepare("update stack set approval = ?")
				.run(JSON.stringify(await old()));

		await write();
		const token = rowOf("app").approval?.token ?? "";
		// the file changes after it was looked at
		await save(`${compose}    pid: host\n`);
		const changed = await approve(token, ["privileged", "pid_host"]);
		expect(changed.revision?.result).toBe("failed");
		expect(rowOf("app").deployedRev).toBeNull();

		await save(compose);
		await write();
		const done = await approve(rowOf("app").approval?.token ?? "", [
			"privileged",
		]);
		expect(done.revision?.result).toBe("succeeded");
	});
});

describe("a secret variable with an everyday value", () => {
	const SHARE = `services:
  web:
    image: busybox:1.36
    network_mode: host
    volumes:
      - share:/share
volumes:
  share:
    driver_opts:
      type: cifs
      o: addr=192.168.1.9,username=media,password=Zq7,file_mode=0660,vers=3.0
      device: //192.168.1.9/share
`;

	test.each([
		"user",
		"file",
		"mode",
		"addr",
		"username",
		"host",
		"network",
		"volume",
		"true",
	])("%s: the approval names its settings and can be given", async (value) => {
		await create(SHARE, value);
		expect((await auto())?.result).toBe("needs-approval");
		const detail = await h.service.get("app");
		for (const key of detail?.approval?.details ?? [])
			expect(key).toMatch(
				/^(network_mode_host\|web\||volume_mount\|\(project\)\|)/,
			);
		const done = await approve(detail?.approval?.token ?? "", [
			"network_mode_host",
			"volume_mount",
		]);
		expect(done.message).not.toContain("review it again");
		expect(done.revision?.result).toBe("succeeded");
	});
});

describe("a server without its secret key", () => {
	test("says what is missing for a setting it cannot keep", async () => {
		await h.close();
		h = stackHarness({ key: null });
		await h.jobs.startup();
		await expect(
			h.service.validate({
				name: "app",
				text: `services:
  web:
    image: busybox:1.36
    volumes: ["share:/share"]
volumes:
  share: { driver: rclone, driver_opts: { pass: Zq7 } }
`,
			}),
		).rejects.toThrow(/secret key.*cannot be approved/);
	});
});
