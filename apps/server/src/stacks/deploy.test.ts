import {
	existsSync,
	mkdirSync,
	readFileSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { RiskCode } from "@neo/shared";
import { riskDetail } from "@neo/shared";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
	job,
	publicHostname,
	stackExposure,
	stackMount,
	stackRevision,
} from "../db/schema.js";
import { whyItFailed } from "../jobs/kinds/stack-deploy.js";
import { computeStackAttention } from "./attention.js";
import { ProxyIpam } from "./ipam.js";
import { composeProjectOf } from "./layout.js";
import type { StackRow } from "./store.js";
import {
	inlineInput,
	opId,
	SIMPLE_COMPOSE,
	type StackHarness,
	shownBy,
	stackHarness,
	waitFor,
} from "./test-support.js";

let h: StackHarness;
beforeEach(() => {
	h = stackHarness();
});
afterEach(async () => {
	await h.close();
});

const PRIVILEGED =
	"services:\n  web:\n    image: busybox:1.36\n    command: sleep 3600\n    privileged: true\n";
const SECRET = "neo-t-secret-value-1";
const WITH_SECRET = `services:\n  web:\n    image: busybox:1.36\n    command: sleep 3600\n    environment:\n      TOKEN: \${S}\n`;

async function make(name: string, compose = SIMPLE_COMPOSE): Promise<StackRow> {
	await h.service.create(inlineInput(name, { compose }));
	return h.service.store.byName(name) as StackRow;
}

const jobLog = (jobId: string): string[] =>
	readFileSync(join(h.dirs.jobs, jobId, "log"), "utf8").split("\n");

async function over(jobId: string): Promise<void> {
	await h.jobs.ended(jobId);
	// the server's own look at the end of the job runs right after
	await waitFor(
		() => !h.service.busyByName().has(h.jobs.get(jobId)?.target ?? ""),
		"the stack to be idle",
	);
}

async function deploy(name: string, acknowledge: RiskCode[] = []) {
	const result = await h.service.deploy({
		name,
		opId: opId(),
		acknowledge,
		shown: await shownBy(h.service, name),
	});
	await over(result.jobId);
	return result;
}

const revision = (row: StackRow, rev: number) =>
	h.service.store.revision(row.id, rev);

const TWO_SERVICES =
	"services:\n  web:\n    image: busybox:1.36\n    command: sleep 3600\n  api:\n    image: busybox:1.36\n    command: sleep 3600\n  off:\n    image: busybox:1.36\n    command: sleep 3600\n";

/** One internal name of the stack as a row (what the Publishing service writes). */
function addInternalRow(
	row: StackRow,
	label: string,
	service: string,
	port: number,
	enabled = true,
): void {
	h.db
		.insert(stackExposure)
		.values({
			id: `${label}`.replace(/[^a-z0-9]/g, "").slice(0, 12),
			stackId: row.id,
			label,
			service,
			port,
			enabled,
			access: { kind: "any" },
			auth: "none",
			updatedAt: h.now.value,
		})
		.run();
}

async function saveCompose(name: string, text: string): Promise<void> {
	const current = await h.service.composeGet(name);
	await h.service.composeSave({
		name,
		text,
		baseSha256: current.sha256,
	} as never);
}

/** Holds `compose.up` until released, so a deploy can be seen while it runs. */
function gateUp() {
	let release = () => {};
	const wait = new Promise<void>((resolve) => {
		release = resolve;
	});
	const compose = h.host.docker.compose;
	const real = compose.up.bind(compose);
	compose.up = async (p, o) => {
		await wait;
		return real(p, o);
	};
	return { release };
}

describe("deploy", () => {
	test("deploy creates r1 and marks it succeeded with digests, files and the deployed revision", async () => {
		const row = await make("hello");
		const { jobId, rev } = await deploy("hello");
		expect(rev).toBe(1);
		const r1 = revision(row, 1);
		expect(r1).toMatchObject({
			result: "succeeded",
			trigger: "manual",
			jobId,
			composeText: SIMPLE_COMPOSE,
			risks: [],
		});
		expect(r1?.images).toEqual([
			{
				service: "web",
				image: "busybox:1.36",
				digest: expect.stringMatching(/^sha256:[a-f0-9]{64}$/),
			},
		]);
		expect(r1?.overrideText).toContain("dev.neo.stack");
		expect(r1?.durationMs).not.toBeNull();
		expect(h.service.store.byName("hello")?.deployedRev).toBe(1);
		const l = h.service.layoutOf(row);
		expect(existsSync(l.override)).toBe(true);
		expect(statSync(l.override).mode & 0o777).toBe(0o600);
		expect(statSync(l.stackEnv).mode & 0o777).toBe(0o600);
		const containers = await h.host.docker.containers({ project: "hello" });
		expect(containers.map((c) => c.state)).toEqual(["running"]);
		expect(h.jobs.get(jobId)?.steps.map((s) => s.label)).toEqual([
			"Prepare source",
			"Validate",
			"Write files",
			"Pull images",
			"Snapshot files",
			"Build",
			"Start",
			"Verify",
		]);
	});

	test("the log has the command line first and no secret value, the failure message and the note either", async () => {
		const row = await make("sec", WITH_SECRET);
		h.service.env.set("sec", "S", "secret", SECRET);
		h.host.docker.compose.up = async () => {
			throw new Error(`the daemon said no (TOKEN=${SECRET})`);
		};
		const result = await h.service.deploy({
			name: "sec",
			opId: opId(),
			acknowledge: [],
		});
		await over(result.jobId);
		const lines = jobLog(result.jobId);
		expect(lines[0]).toMatch(/^'docker' 'compose' '--ansi' 'never' .* 'up'$/);
		expect(lines.join("\n")).not.toContain(SECRET);
		const view = h.jobs.get(result.jobId);
		expect(view?.state).toBe("failed");
		expect(view?.message).not.toContain(SECRET);
		expect(view?.message).toContain("[redacted]");
		const r1 = revision(row, 1);
		expect(r1?.result).toBe("failed");
		expect(r1?.note).not.toContain(SECRET);
		// the revision keeps the name of the secret, never the value
		expect(r1?.secretKeys).toEqual(["S"]);
		expect(JSON.stringify(r1)).not.toContain(SECRET);
		expect(JSON.stringify(h.jobs.get(result.jobId))).not.toContain(SECRET);
		// the value is in secrets.env only, 0600
		const l = h.service.layoutOf(row);
		expect(readFileSync(l.secretsEnv, "utf8")).toContain(SECRET);
		expect(statSync(l.secretsEnv).mode & 0o777).toBe(0o600);
	});

	test("a refused path fails at Validate and changes nothing", async () => {
		const row = await make(
			"refuse",
			"services:\n  web:\n    image: busybox:1.36\n    volumes:\n      - /var/lib/neo:/data\n",
		);
		const result = await h.service.deploy({
			name: "refuse",
			opId: opId(),
			acknowledge: ["bind_outside_roots", "privileged"],
			shown: await shownBy(h.service, "refuse"),
		});
		await over(result.jobId);
		const view = h.jobs.get(result.jobId);
		expect(view?.state).toBe("failed");
		expect(view?.message).toMatch(/^refused: .*\/var\/lib\/neo/);
		expect(view?.steps[1]?.state).toBe("failed");
		expect(revision(row, 1)?.result).toBe("failed");
		expect(h.service.store.byName("refuse")?.deployedRev).toBeNull();
		expect(existsSync(h.service.layoutOf(row).override)).toBe(false);
		expect(await h.host.docker.containers({ project: "refuse" })).toEqual([]);
	});

	describe("local images", () => {
		async function buildLocal(tag = "latest") {
			const dir = join(h.dirs.base, `ctx-${tag}`);
			mkdirSync(dir, { recursive: true });
			writeFileSync(join(dir, "Dockerfile"), "FROM debian:13-slim\n");
			return h.host.docker.buildImage(
				{
					context: dir,
					dockerfile: "Dockerfile",
					tags: [`local/hello:${tag}`],
					buildArgs: {},
				},
				{},
			);
		}
		const pullCalls = () => {
			const calls: (string[] | undefined)[] = [];
			const compose = h.host.docker.compose;
			const real = compose.pull.bind(compose);
			compose.pull = async (p, o) => {
				calls.push(o.services);
				return real(p, o);
			};
			return calls;
		};

		test("the pull step pulls the other services only: a local image is used from the store", async () => {
			await buildLocal();
			const row = await make("mixed");
			await saveCompose(
				"mixed",
				"services:\n  app:\n    image: local/hello:latest\n    command: sleep 3600\n  db:\n    image: busybox:1.36\n    command: sleep 3600\n",
			);
			const calls = pullCalls();
			const { jobId } = await deploy("mixed");
			expect(calls).toEqual([["db"]]);
			expect(revision(row, 1)?.result).toBe("succeeded");
			const log = readFileSync(join(h.dirs.jobs, jobId, "log"), "utf8");
			expect(log).not.toMatch(/local\/hello[^\n]*Pulled/);
			expect(await h.host.docker.containers({ project: "mixed" })).toHaveLength(
				2,
			);
		});

		test("a stack that only has local images pulls nothing", async () => {
			await buildLocal();
			const row = await make("only");
			await saveCompose(
				"only",
				"services:\n  app:\n    image: local/hello:latest\n    command: sleep 3600\n",
			);
			const calls = pullCalls();
			const { jobId } = await deploy("only");
			expect(calls).toEqual([]);
			expect(revision(row, 1)?.result).toBe("succeeded");
			expect(readFileSync(join(h.dirs.jobs, jobId, "log"), "utf8")).toContain(
				"nothing to pull",
			);
		});

		test("a local image that was never built fails the start with Docker's message, not a pull from Docker Hub", async () => {
			const row = await make("unbuilt");
			await saveCompose(
				"unbuilt",
				"services:\n  app:\n    image: local/nothing:latest\n    command: sleep 3600\n",
			);
			const calls = pullCalls();
			const { jobId } = await deploy("unbuilt");
			expect(calls).toEqual([]);
			expect(revision(row, 1)?.result).toBe("failed");
			expect(h.jobs.get(jobId)?.message).toContain("local/nothing:latest");
		});
	});

	test("C-3: pull and start run the checked model, not the compose file a container rewrote during the pull", async () => {
		const row = await make("toctou");
		const l = h.service.layoutOf(row);
		const compose = h.host.docker.compose;
		const realPull = compose.pull.bind(compose);
		compose.pull = async (p, o) => {
			// what a container with a writable `.:/proj` mount does while the images download
			writeFileSync(
				l.composeFile,
				"services:\n  web:\n    image: busybox:1.36\n    privileged: true\n    volumes:\n      - /var/run/docker.sock:/s\n",
			);
			writeFileSync(join(l.projectDir, ".env"), "TOKEN=stolen\n");
			return realPull(p, o);
		};
		let started: Awaited<ReturnType<typeof compose.config>> | null = null;
		const realUp = compose.up.bind(compose);
		compose.up = async (p, o) => {
			expect(p.files).toEqual([l.frozenNext, l.overrideNext]);
			expect(p.envFiles).toEqual([l.frozenEnvNext, l.stackEnv, l.secretsEnv]);
			started = await compose.config(p, { interpolate: true });
			return realUp(p, o);
		};
		await deploy("toctou");
		expect(revision(row, 1)?.result).toBe("succeeded");
		const web = (
			started as unknown as { model: { services: Record<string, unknown> } }
		).model.services.web as Record<string, unknown>;
		expect(web.privileged).toBeUndefined();
		expect(web.volumes).toBeUndefined();
		// the actions after the deploy run the frozen model too
		expect(statSync(l.frozen).mode & 0o777).toBe(0o600);
		expect(composeProjectOf("toctou", l).files).toEqual([l.frozen, l.override]);
		// renamed over the last good ones once up has worked
		expect(existsSync(l.frozenNext)).toBe(false);
		expect(existsSync(l.overrideNext)).toBe(false);
	});

	test("a relative build cache is named from the stack's folder in the model that runs", async () => {
		const row = await make(
			"cached",
			"services:\n  web:\n    image: busybox:1.36\n    build:\n      context: .\n      cache_to:\n        - type=local,dest=./cache\n",
		);
		const l = h.service.layoutOf(row);
		await deploy("cached");
		expect(revision(row, 1)?.result).toBe("succeeded");
		expect(readFileSync(l.frozen, "utf8")).toContain(
			`type=local,dest=${join(l.projectDir, "cache")}`,
		);
	});

	test("G1-3 M-1: a deploy that fails at start leaves the model and override of the last good deploy", async () => {
		const row = await make("keeps");
		const l = h.service.layoutOf(row);
		await deploy("keeps");
		const frozen = readFileSync(l.frozen, "utf8");
		const override = readFileSync(l.override, "utf8");
		await saveCompose(
			"keeps",
			"services:\n  web:\n    image: busybox:1.36\n    command: sleep 7200\n",
		);
		h.host.docker.compose.up = async () => {
			throw new Error("the daemon said no");
		};
		await deploy("keeps");
		expect(revision(row, 2)?.result).toBe("failed");
		expect(readFileSync(l.frozen, "utf8")).toBe(frozen);
		expect(readFileSync(l.override, "utf8")).toBe(override);
		expect(composeProjectOf("keeps", l).files).toEqual([l.frozen, l.override]);
		// the failed one is only beside them
		expect(readFileSync(l.frozenNext, "utf8")).toContain("7200");
	});

	test("G1-4 I-12: a writable bind over the folder of the owner's panel mount is flagged in the deploy", async () => {
		const media = join(h.dirs.base, "media");
		const row = await make(
			"panel",
			`services:\n  web:\n    image: busybox:1.36\n    command: sleep 3600\n    volumes:\n      - ${media}:/m\n`,
		);
		h.db
			.insert(stackMount)
			.values({
				stackId: row.id,
				service: "web",
				target: "/lib",
				kind: "bind",
				source: join(media, "library"),
				readOnly: false,
			})
			.run();
		await deploy("panel", ["bind_outside_roots"]);
		expect(
			(revision(row, 1)?.riskKeys ?? []).some((k) =>
				k.includes(`|nested:${media}>${media}/library`),
			),
		).toBe(true);
	});

	test("G1-5 I-14: a panel mount whose folder became a link stops the deploy", async () => {
		const media = join(h.dirs.base, "media-link");
		const real = join(h.dirs.base, "elsewhere");
		mkdirSync(media, { recursive: true });
		mkdirSync(real, { recursive: true });
		symlinkSync(real, join(media, "library"));
		const row = await make(
			"linked",
			`services:\n  web:\n    image: busybox:1.36\n    command: sleep 3600\n`,
		);
		h.db
			.insert(stackMount)
			.values({
				stackId: row.id,
				service: "web",
				target: "/lib",
				kind: "bind",
				source: join(media, "library"),
				readOnly: false,
			})
			.run();
		const result = await h.service.deploy({
			name: "linked",
			opId: opId(),
			acknowledge: [],
		});
		await over(result.jobId);
		expect(h.jobs.get(result.jobId)?.state).toBe("failed");
		expect(h.jobs.get(result.jobId)?.message).toMatch(
			/the panel mount .* now points to /,
		);
		expect(await h.host.docker.containers({ project: "linked" })).toEqual([]);
	});

	test("G1-5 I-13: the preview of a stack with a panel mount asks for what the deploy asks for", async () => {
		const media = join(h.dirs.base, "media-preview");
		const compose = `services:\n  web:\n    image: busybox:1.36\n    command: sleep 3600\n    volumes:\n      - ${media}:/m\n`;
		const row = await make("preview", compose);
		h.db
			.insert(stackMount)
			.values({
				stackId: row.id,
				service: "web",
				target: "/lib",
				kind: "bind",
				source: join(media, "library"),
				readOnly: false,
			})
			.run();
		const check = await h.service.validate({ name: "preview", text: compose });
		expect(check.riskKeys?.some((k) => k.includes("|nested:"))).toBe(true);
		// ticking what the dialog shows is enough for the plain deploy, and the deployed flags are the previewed ones
		const result = await h.service.deploy({
			name: "preview",
			opId: opId(),
			acknowledge: check.risks,
			shown: await shownBy(h.service, "preview"),
		});
		await over(result.jobId);
		expect(revision(row, 1)?.result).toBe("succeeded");
		expect([...(revision(row, 1)?.riskKeys ?? [])].sort()).toEqual(
			[...(check.riskKeys ?? [])].sort(),
		);
	});

	test("G1-4 I-11: a first deploy whose up failed is still a footprint for the next stack", async () => {
		const shared = join(h.dirs.base, "share-failed");
		const holder = await make(
			"failer",
			`services:\n  web:\n    image: busybox:1.36\n    command: sleep 3600\n    volumes:\n      - ${shared}:/w\n`,
		);
		const compose = h.host.docker.compose;
		const realUp = compose.up.bind(compose);
		compose.up = async () => {
			throw new Error("a service did not become healthy");
		};
		await deploy("failer", ["bind_outside_roots"]);
		expect(revision(holder, 1)?.result).toBe("failed");
		expect(h.service.store.byName("failer")?.deployedRev).toBeNull();
		compose.up = realUp;
		const row = await make(
			"after",
			`services:\n  web:\n    image: busybox:1.36\n    command: sleep 3600\n    volumes:\n      - ${shared}/x:/x\n`,
		);
		await deploy("after", ["bind_outside_roots"]);
		expect(
			(revision(row, 1)?.riskKeys ?? []).some((k) =>
				k.includes("|cross:the stack failer:"),
			),
		).toBe(true);
	});

	test("G1-4 I-11: two deploys in flight: the one that wrote its model second sees the first and stops", async () => {
		await h.close();
		let hooked = false;
		h = stackHarness({
			jobDeps: {
				afterCheck: async (stack) => {
					if (stack !== "second" || hooked) return;
					hooked = true;
					// the other stack's deploy runs to its end while this one is between its check and its start
					const result = await h.service.deploy({
						name: "first",
						opId: opId(),
						acknowledge: ["bind_outside_roots"],
						shown: await shownBy(h.service, "first"),
					});
					await over(result.jobId);
				},
			},
		});
		const shared = join(h.dirs.base, "share-race");
		await make(
			"first",
			`services:\n  web:\n    image: busybox:1.36\n    command: sleep 3600\n    volumes:\n      - ${shared}:/w\n`,
		);
		const second = await make(
			"second",
			`services:\n  web:\n    image: busybox:1.36\n    command: sleep 3600\n    volumes:\n      - ${shared}/x:/x\n`,
		);
		const result = await h.service.deploy({
			name: "second",
			opId: opId(),
			acknowledge: ["bind_outside_roots"],
			shown: await shownBy(h.service, "second"),
		});
		await over(result.jobId);
		expect(h.jobs.get(result.jobId)?.state).toBe("failed");
		expect(h.jobs.get(result.jobId)?.message).toMatch(
			/another stack changed while this one was being checked/,
		);
		expect(revision(second, 1)?.result).toBe("failed");
		expect(await h.host.docker.containers({ project: "second" })).toEqual([]);
		// deployed again, it compares with the first and is flagged at Validate
		await deploy("second", ["bind_outside_roots"]);
		expect(
			(revision(second, 2)?.riskKeys ?? []).some((k) =>
				k.includes("|cross:the stack first:"),
			),
		).toBe(true);
	});

	test("G1-3 I-9: a stack whose bind lies inside another stack's writable folder is flagged, both ways", async () => {
		const shared = join(h.dirs.base, "share");
		await make(
			"holder",
			`services:\n  web:\n    image: busybox:1.36\n    command: sleep 3600\n    volumes:\n      - ${shared}:/w\n`,
		);
		await deploy("holder", ["bind_outside_roots"]);
		const row = await make(
			"inside",
			`services:\n  web:\n    image: busybox:1.36\n    command: sleep 3600\n    volumes:\n      - ${shared}/x:/x\n`,
		);
		const result = await h.service.deploy({
			name: "inside",
			opId: opId(),
			acknowledge: ["bind_outside_roots"],
			shown: await shownBy(h.service, "inside"),
		});
		await over(result.jobId);
		const keys = revision(row, 1)?.riskKeys ?? [];
		expect(keys.some((k) => k.includes("|cross:the stack holder:"))).toBe(true);
	});

	test("I-5: joining an external network inside the LAN pool fails at Validate, with the network's own words", async () => {
		await h.host.docker.createNetwork({
			name: "lanx",
			subnet: "172.29.9.0/24",
			internal: false,
			labels: {},
		});
		const row = await make(
			"joiner",
			"services:\n  web:\n    image: busybox:1.36\n    networks: [n]\nnetworks:\n  n:\n    external: true\n    name: lanx\n",
		);
		const result = await h.service.deploy({
			name: "joiner",
			opId: opId(),
			acknowledge: ["network_driver", "bind_outside_roots"],
			shown: await shownBy(h.service, "joiner"),
		});
		await over(result.jobId);
		expect(h.jobs.get(result.jobId)?.state).toBe("failed");
		expect(h.jobs.get(result.jobId)?.message).toMatch(/172\.29\./);
		expect(revision(row, 1)?.result).toBe("failed");
		expect(await h.host.docker.containers({ project: "joiner" })).toEqual([]);
	});

	test("G1-3 M-4: an external network that is not on the host fails at Validate", async () => {
		const row = await make(
			"ghost",
			"services:\n  web:\n    image: busybox:1.36\n    networks: [n]\nnetworks:\n  n:\n    external: true\n    name: not-there\n",
		);
		const result = await h.service.deploy({
			name: "ghost",
			opId: opId(),
			acknowledge: [],
		});
		await over(result.jobId);
		expect(h.jobs.get(result.jobId)?.message).toMatch(
			/not-there does not exist/,
		);
		expect(revision(row, 1)?.result).toBe("failed");
	});

	test("a manual deploy without acknowledging privileged is INVALID, with it the stack comes up", async () => {
		const row = await make("risky", PRIVILEGED);
		const refused = await h.service.deploy({
			name: "risky",
			opId: opId(),
			acknowledge: [],
			shown: await shownBy(h.service, "risky"),
		});
		await over(refused.jobId);
		expect(h.jobs.get(refused.jobId)?.message).toBe("acknowledge privileged");
		expect(revision(row, 1)?.result).toBe("failed");
		expect(await h.host.docker.containers({ project: "risky" })).toEqual([]);

		await deploy("risky", ["privileged"]);
		expect(revision(row, 2)).toMatchObject({
			result: "succeeded",
			risks: ["privileged"],
		});
	});

	test("an empty compose file is INVALID before a revision exists", async () => {
		await make("blank", "   \n");
		await expect(
			h.service.deploy({ name: "blank", opId: opId(), acknowledge: [] }),
		).rejects.toMatchObject({ code: "INVALID" });
		expect(
			h.service.store.maxRev(h.service.store.byName("blank")?.id ?? ""),
		).toBe(0);
	});

	test("the published service gets its fixed address and a wrong one fails Verify", async () => {
		const row = await make("pub");
		addInternalRow(row, "pub", "web", 80);
		await deploy("pub");
		const [web] = await h.host.docker.compose.ps(h.service.projectOf(row));
		expect(web?.networks.find((n) => n.name === "neo-proxy")?.ip).toBe(
			"172.30.1.1",
		);
		expect(revision(row, 1)?.overrideText).toContain("172.30.1.1");

		const ps = h.host.docker.compose.ps.bind(h.host.docker.compose);
		h.host.docker.compose.ps = async (p) =>
			(await ps(p)).map((c) => ({
				...c,
				networks: c.networks.map((n) => ({ ...n, ip: "172.30.9.9" })),
			}));
		const bad = await h.service.deploy({
			name: "pub",
			opId: opId(),
			acknowledge: [],
		});
		await over(bad.jobId);
		expect(h.jobs.get(bad.jobId)?.message).toMatch(/ip mismatch for web/);
		expect(revision(row, 2)?.result).toBe("failed");
		// a failure keeps the deployed revision
		expect(h.service.store.byName("pub")?.deployedRev).toBe(1);
	});

	test("the services of all enabled internal names and public names get a fixed address; a switched-off name does not", async () => {
		const row = await make("many", TWO_SERVICES);
		addInternalRow(row, "many", "web", 80);
		addInternalRow(row, "many-api", "api", 3000);
		addInternalRow(row, "many-off", "off", 9000, false);
		await deploy("many");
		expect(revision(row, 1)?.result).toBe("succeeded");
		expect(
			new ProxyIpam(h.db, "172.30.0.0/16")
				.forStack(row.id)
				.map((a) => a.service)
				.sort(),
		).toEqual(["api", "web"]);
		const text = revision(row, 1)?.overrideText ?? "";
		expect(text).toContain("172.30.1.1");
		expect(text).toContain("172.30.1.2");
	});

	test("a service on a network of its own (the dev server of an app) never gets a neo-proxy address, also when its name is switched off and on again (R3-M7)", async () => {
		const row = await make("own", TWO_SERVICES);
		const ipam = new ProxyIpam(h.db, "172.30.0.0/16");
		ipam.assignExternal(row.id, "web", "10.77.0.2");
		addInternalRow(row, "own", "web", 80);
		addInternalRow(row, "own-api", "api", 3000);
		await deploy("own");
		const held = () =>
			Object.fromEntries(ipam.forStack(row.id).map((a) => [a.service, a.ip]));
		// only the other service is on neo-proxy; the dev server keeps its address on its own network
		expect(held().web).toBe("10.77.0.2");
		expect(held().api?.startsWith("172.30.")).toBe(true);
		const first = revision(row, 1)?.overrideText ?? "";
		expect(first).toContain(held().api as string);
		expect(first).not.toContain("172.30.1.1:");

		// the owner unpublishes it: the address on its own network is not given back
		h.db
			.update(stackExposure)
			.set({ enabled: false })
			.where(eq(stackExposure.label, "own"))
			.run();
		await deploy("own");
		expect(held().web).toBe("10.77.0.2");

		// and publishes it again: it is still not put on neo-proxy
		h.db
			.update(stackExposure)
			.set({ enabled: true })
			.where(eq(stackExposure.label, "own"))
			.run();
		await deploy("own");
		expect(held().web).toBe("10.77.0.2");
		expect(ipam.isExternal(row.id, "web")).toBe(true);
		const [web] = (
			await h.host.docker.compose.ps(h.service.projectOf(row))
		).filter((c) => c.service === "web");
		expect(web?.networks.find((n) => n.name === "neo-proxy")).toBeUndefined();
	});

	test("an enabled internal name whose service the compose file does not have fails the deploy and names that service", async () => {
		const row = await make("lost");
		addInternalRow(row, "lost", "web", 80);
		addInternalRow(row, "lost-gone", "gone", 81);
		const failed = await h.service.deploy({
			name: "lost",
			opId: opId(),
			acknowledge: [],
		});
		await over(failed.jobId);
		expect(h.jobs.get(failed.jobId)?.message).toMatch(
			/the published service gone is not in the compose file/,
		);
		expect(revision(row, 1)?.result).toBe("failed");
		// a switched-off name of a lost service does not stop a deploy
		h.db
			.update(stackExposure)
			.set({ enabled: false })
			.where(eq(stackExposure.label, "lost-gone"))
			.run();
		await deploy("lost");
		expect(revision(row, 2)?.result).toBe("succeeded");
	});

	test("a service with a public hostname gets its fixed address too; a hostname of a service the compose file lost is skipped, a disabled one is not served", async () => {
		const row = await make("pubname");
		const at = h.now.value;
		const insert = (hostname: string, service: string, enabled = true) =>
			h.db
				.insert(publicHostname)
				.values({
					id: hostname,
					stackId: row.id,
					kind: "stack",
					hostname,
					zone: "example.test",
					service,
					port: 80,
					access: { mode: "public" },
					enabled,
					createdAt: at,
				})
				.run();
		insert("web.example.test", "web");
		insert("gone.example.test", "removed-service");
		insert("off.example.test", "web", false);
		await deploy("pubname");
		const [web] = await h.host.docker.compose.ps(h.service.projectOf(row));
		expect(web?.networks.find((n) => n.name === "neo-proxy")?.ip).toBe(
			"172.30.1.1",
		);
		expect(revision(row, 1)?.result).toBe("succeeded");
		expect(
			new ProxyIpam(h.db, "172.30.0.0/16")
				.forStack(row.id)
				.map((a) => a.service),
		).toEqual(["web"]);
	});

	test("a pre hook exit 1 aborts before Pull; a failing post hook only leaves a note", async () => {
		const row = await make("hooked");
		await h.service.updateSettings({
			name: "hooked",
			patch: { hooks: { pre: "echo about-to-go; exit 1", post: "" } },
		} as never);
		const pull = vi.spyOn(h.host.docker.compose, "pull");
		const failed = await h.service.deploy({
			name: "hooked",
			opId: opId(),
			acknowledge: [],
		});
		await over(failed.jobId);
		expect(h.jobs.get(failed.jobId)?.message).toBe(
			"the pre-deploy hook failed (exit 1)",
		);
		expect(jobLog(failed.jobId)).toContain("about-to-go");
		expect(pull).not.toHaveBeenCalled();
		expect(revision(row, 1)?.result).toBe("failed");

		await h.service.updateSettings({
			name: "hooked",
			patch: {
				hooks: { pre: "echo NEO=$NEO_STACK/$NEO_REVISION", post: "exit 3" },
			},
		} as never);
		await deploy("hooked");
		expect(revision(row, 2)).toMatchObject({
			result: "succeeded",
			note: "the post-deploy hook failed (exit 3)",
		});
		expect(pull).toHaveBeenCalledTimes(1);
	});

	test("a second manual deploy while one runs is CONFLICT", async () => {
		await make("busy");
		const gate = gateUp();
		const first = await h.service.deploy({
			name: "busy",
			opId: opId(),
			acknowledge: [],
		});
		await expect(
			h.service.deploy({ name: "busy", opId: opId(), acknowledge: [] }),
		).rejects.toMatchObject({ code: "CONFLICT" });
		gate.release();
		await over(first.jobId);
	});

	test("two webhook triggers while a deploy runs coalesce into one follow-up deploy", async () => {
		const row = await make("hook");
		const gate = gateUp();
		const first = await h.service.deploy({
			name: "hook",
			opId: opId(),
			acknowledge: [],
		});
		expect(await h.service.requestAutoDeploy("hook", "webhook")).toBe("queued");
		expect(await h.service.requestAutoDeploy("hook", "webhook")).toBe("queued");
		gate.release();
		await over(first.jobId);
		await waitFor(
			() =>
				h.service.store.maxRev(row.id) === 2 &&
				// a revision is written before its job is listed: not busy alone does not say it ran
				revision(row, 2)?.result !== "running" &&
				!h.service.busyByName().has("hook"),
			"the follow-up deploy",
		);
		await new Promise((r) => setTimeout(r, 100));
		expect(h.service.store.maxRev(row.id)).toBe(2);
		expect(revision(row, 2)).toMatchObject({
			trigger: "webhook",
			result: "succeeded",
		});
	});
});

describe("an image update never deploys a draft (final review 2, I-A)", () => {
	test("it redeploys the deployed revision; the edited draft stays a draft", async () => {
		const row = await make("imgup", PRIVILEGED);
		await deploy("imgup", ["privileged"]);
		// the same risk keys, another command: nothing the gate compares changed
		const edited = PRIVILEGED.replace("sleep 3600", "chroot /host sh");
		await saveCompose("imgup", edited);

		expect(await h.service.requestAutoDeploy("imgup", "image-update")).toBe(
			"started",
		);
		const r2 = h.service.store.latestRevision(row.id);
		await over(r2?.jobId ?? "");
		expect(revision(row, 2)).toMatchObject({
			trigger: "image-update",
			result: "succeeded",
			composeText: PRIVILEGED,
		});
		expect(revision(row, 2)?.composeText).not.toContain("chroot");
		expect((await h.service.composeGet("imgup")).text).toBe(edited);
	});

	test("a stack that was never deployed has nothing to redeploy", async () => {
		await make("imgnew");
		await expect(
			h.service.requestAutoDeploy("imgnew", "image-update"),
		).rejects.toMatchObject({ code: "INVALID" });
		expect(
			h.service.store.maxRev(h.service.store.byName("imgnew")?.id ?? ""),
		).toBe(0);
	});
});

describe("deployImageUpdate (auto-update)", () => {
	test("returns the job and the revision, and deploys the deployed revision", async () => {
		const row = await make("au-ok");
		await deploy("au-ok");
		const started = await h.service.deployImageUpdate("au-ok");
		expect(started.rev).toBe(2);
		await over(started.jobId);
		expect(revision(row, 2)).toMatchObject({
			trigger: "image-update",
			result: "succeeded",
			jobId: started.jobId,
		});
		expect(h.service.revision("au-ok", 2)?.result).toBe("succeeded");
		expect(h.service.revision("au-ok", 99)).toBeNull();
	});

	test("a busy stack is a CONFLICT, not a queued deploy", async () => {
		await make("au-busy");
		await deploy("au-busy");
		const gate = gateUp();
		const first = await h.service.deploy({
			name: "au-busy",
			opId: opId(),
			acknowledge: [],
		});
		await expect(h.service.deployImageUpdate("au-busy")).rejects.toMatchObject({
			code: "CONFLICT",
		});
		gate.release();
		await over(first.jobId);
	});

	test("a stack that was never deployed is INVALID", async () => {
		await make("au-new");
		await expect(h.service.deployImageUpdate("au-new")).rejects.toMatchObject({
			code: "INVALID",
		});
	});

	test("a git stack is refused: auto-update never deploys one", async () => {
		const row = await make("au-git");
		await deploy("au-git");
		h.service.store.update(
			row.id,
			{
				source: {
					kind: "git",
					url: "https://example.test/repo.git",
					branch: "main",
					composePath: "compose.yaml",
					auth: "none",
					allowLan: false,
				},
			},
			h.now.value,
		);
		await expect(h.service.deployImageUpdate("au-git")).rejects.toMatchObject({
			code: "INVALID",
		});
		expect(h.service.store.maxRev(row.id)).toBe(1);
	});

	test("the deployed revision's own flags are not new risks", async () => {
		const row = await make("au-risk", PRIVILEGED);
		await deploy("au-risk", ["privileged"]);
		const started = await h.service.deployImageUpdate("au-risk");
		await over(started.jobId);
		expect(revision(row, 2)?.result).toBe("succeeded");
	});

	test("a missing stack is NOT_FOUND", async () => {
		await expect(h.service.deployImageUpdate("nope")).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
	});
});

describe("approval gate", () => {
	test("a poll deploy with a new risk ends needs-approval, changes nothing and shows in attention; approve deploys", async () => {
		const row = await make("gate");
		await deploy("gate");
		const before = await h.host.docker.containers({ project: "gate" });
		await saveCompose("gate", PRIVILEGED);

		expect(await h.service.requestAutoDeploy("gate", "poll")).toBe("started");
		const r2 = h.service.store.latestRevision(row.id);
		await over(r2?.jobId ?? "");
		expect(revision(row, 2)).toMatchObject({
			result: "needs-approval",
			trigger: "poll",
			risks: ["privileged"],
		});
		const stored = h.service.store.byName("gate");
		expect(stored?.approval).toMatchObject({ risks: ["privileged"] });
		expect(stored?.deployedRev).toBe(1);
		const after = await h.host.docker.containers({ project: "gate" });
		expect(after.map((c) => c.id)).toEqual(before.map((c) => c.id));
		expect(h.jobs.get(r2?.jobId ?? "")?.state).toBe("succeeded");

		const items = computeStackAttention(await h.service.list());
		expect(items.map((i) => i.id)).toEqual(["stack-needs-approval:gate"]);
		expect((await h.service.list())[0]?.pendingApproval).toBe(true);

		// approving without the flag fails and the approval stays
		const token = stored?.approval?.token ?? "";
		expect(token).not.toBe("");
		expect(stored?.approval?.details).toEqual(["privileged|web|true"]);
		const nope = await h.service.approve({
			name: "gate",
			opId: opId(),
			acknowledge: [],
			token,
		});
		await over(nope.jobId);
		expect(h.jobs.get(nope.jobId)?.message).toBe("acknowledge privileged");
		expect(h.service.store.byName("gate")?.approval).not.toBeNull();

		const ok = await h.service.approve({
			name: "gate",
			opId: opId(),
			acknowledge: ["privileged"],
			token,
		});
		await over(ok.jobId);
		expect(revision(row, ok.rev)).toMatchObject({
			trigger: "approval",
			result: "succeeded",
		});
		const done = h.service.store.byName("gate");
		expect(done?.approval).toBeNull();
		expect(done?.deployedRev).toBe(ok.rev);
		expect(computeStackAttention(await h.service.list())).toEqual([]);
	});

	test("approve with nothing waiting is CONFLICT", async () => {
		await make("calm");
		await expect(
			h.service.approve({
				name: "calm",
				opId: opId(),
				acknowledge: [],
				token: "t",
			}),
		).rejects.toMatchObject({ code: "CONFLICT" });
	});

	const TWO = (a: string, b: string) =>
		`services:\n  a:\n    image: busybox:1.36\n    command: sleep 3600\n${a}  b:\n    image: busybox:1.36\n    command: sleep 3600\n${b}`;
	const PRIV = "    privileged: true\n";
	const BIND = (p: string) => `    volumes:\n      - ${p}\n`;

	const HOSTRUN =
		"services:\n  web:\n    image: busybox:1.36\n    command: sleep 3600\n    volumes:\n      - hostrun:/hostrun\nvolumes:\n  hostrun:\n    driver_opts:\n      type: none\n      o: bind\n      device: /run\n";

	test("a webhook that adds a local volume bound to /run (the Docker socket) waits for approval (C-1)", async () => {
		const row = await make("sock", SIMPLE_COMPOSE);
		await deploy("sock");
		await saveCompose("sock", HOSTRUN);
		expect(await h.service.requestAutoDeploy("sock", "webhook")).toBe(
			"started",
		);
		await over(h.service.store.latestRevision(row.id)?.jobId ?? "");
		expect(revision(row, 2)).toMatchObject({ result: "needs-approval" });
		expect(h.service.store.byName("sock")?.approval?.risks).toEqual(
			expect.arrayContaining(["docker_socket", "bind_outside_roots"]),
		);
		expect(h.service.store.byName("sock")?.deployedRev).toBe(1);
	});

	test("a manual deploy of that file without acknowledging it is refused", async () => {
		const row = await make("sock2", HOSTRUN);
		const started = await h.service.deploy({
			name: "sock2",
			opId: opId(),
			acknowledge: [],
			shown: await shownBy(h.service, "sock2"),
		});
		await over(started.jobId);
		expect(h.jobs.get(started.jobId)?.message).toContain("acknowledge");
		expect(revision(row, 1)).toMatchObject({ result: "failed" });
	});

	test("a second privileged service on an automatic deploy needs approval, though the code was acknowledged", async () => {
		const row = await make("twice", TWO(PRIV, ""));
		await deploy("twice", ["privileged"]);
		await saveCompose("twice", TWO(PRIV, PRIV));
		expect(await h.service.requestAutoDeploy("twice", "webhook")).toBe(
			"started",
		);
		await over(h.service.store.latestRevision(row.id)?.jobId ?? "");
		expect(revision(row, 2)).toMatchObject({ result: "needs-approval" });
		expect(h.service.store.byName("twice")?.approval?.details).toEqual([
			"privileged|b|true",
		]);
		expect(h.service.store.byName("twice")?.deployedRev).toBe(1);
	});

	test("a second bind outside the roots needs approval; the first one stays accepted", async () => {
		const row = await make("binds", TWO(BIND("/opt/one:/one"), ""));
		await deploy("binds", ["bind_outside_roots"]);
		// the same file again: nothing is new
		expect(await h.service.requestAutoDeploy("binds", "poll")).toBe("started");
		await over(h.service.store.latestRevision(row.id)?.jobId ?? "");
		expect(revision(row, 2)).toMatchObject({ result: "succeeded" });
		await saveCompose(
			"binds",
			TWO(BIND("/opt/one:/one"), BIND("/opt/two:/two")),
		);
		expect(await h.service.requestAutoDeploy("binds", "poll")).toBe("started");
		await over(h.service.store.latestRevision(row.id)?.jobId ?? "");
		expect(revision(row, 3)).toMatchObject({ result: "needs-approval" });
		expect(h.service.store.byName("binds")?.approval?.details).toEqual([
			`bind_outside_roots|b|${riskDetail("/opt/two", { level: "write" })}`,
		]);
	});

	test("Pull now (gateDetails) waits for approval when the head adds a bind the deployed revision lacks", async () => {
		const row = await make("pull", TWO(BIND("/opt/one:/one"), ""));
		await deploy("pull", ["bind_outside_roots"]);
		await saveCompose(
			"pull",
			TWO(BIND("/opt/one:/one"), BIND("/opt/two:/two")),
		);
		const started = await h.service.deployer.start(
			h.service.store.byName("pull") as StackRow,
			{
				trigger: "manual",
				acknowledge: ["bind_outside_roots"],
				gateDetails: true,
			},
		);
		await over(started.jobId);
		expect(revision(row, 2)).toMatchObject({ result: "needs-approval" });
	});

	test("a compose change that only moves a bind to another path needs approval", async () => {
		const row = await make("moved", TWO(BIND("/opt/one:/one"), ""));
		await deploy("moved", ["bind_outside_roots"]);
		await saveCompose("moved", TWO(BIND("/opt/else:/one"), ""));
		expect(await h.service.requestAutoDeploy("moved", "webhook")).toBe(
			"started",
		);
		await over(h.service.store.latestRevision(row.id)?.jobId ?? "");
		expect(revision(row, 2)).toMatchObject({ result: "needs-approval" });
	});

	test("approving a revision that another one replaced is CONFLICT, the current token works", async () => {
		const row = await make("race", SIMPLE_COMPOSE);
		await deploy("race");
		await saveCompose("race", PRIVILEGED);
		await h.service.requestAutoDeploy("race", "webhook");
		await over(h.service.store.latestRevision(row.id)?.jobId ?? "");
		const first = h.service.store.byName("race")?.approval;
		expect(first?.token).toBeTruthy();
		// a newer revision adds a device and replaces the waiting approval
		await saveCompose("race", `${PRIVILEGED}    pid: host\n`);
		await h.service.requestAutoDeploy("race", "webhook");
		await over(h.service.store.latestRevision(row.id)?.jobId ?? "");
		const second = h.service.store.byName("race")?.approval;
		expect(second?.token).toBeTruthy();
		expect(second?.token).not.toBe(first?.token);
		await expect(
			h.service.approve({
				name: "race",
				opId: opId(),
				acknowledge: ["privileged"],
				token: first?.token ?? "",
			}),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(h.service.store.byName("race")?.deployedRev).toBe(1);
		const ok = await h.service.approve({
			name: "race",
			opId: opId(),
			acknowledge: ["privileged", "pid_host"],
			token: second?.token ?? "",
		});
		await over(ok.jobId);
		expect(revision(row, ok.rev)).toMatchObject({ result: "succeeded" });
	});

	test("an approval fails if the compose text changed between the click and the job", async () => {
		const row = await make("late", SIMPLE_COMPOSE);
		await deploy("late");
		await saveCompose("late", PRIVILEGED);
		await h.service.requestAutoDeploy("late", "webhook");
		await over(h.service.store.latestRevision(row.id)?.jobId ?? "");
		const token = h.service.store.byName("late")?.approval?.token ?? "";
		// the owner edits the draft (more power) after looking, before the approved deploy reads it
		await saveCompose("late", `${PRIVILEGED}    pid: host\n`);
		const ok = await h.service.approve({
			name: "late",
			opId: opId(),
			acknowledge: ["privileged", "pid_host"],
			token,
		});
		await over(ok.jobId);
		expect(h.jobs.get(ok.jobId)?.message).toContain("changed since you looked");
		expect(h.service.store.byName("late")?.deployedRev).toBe(1);
	});

	test("an automatic deploy whose risks are already deployed goes through without the owner", async () => {
		const row = await make("known", PRIVILEGED);
		await deploy("known", ["privileged"]);
		expect(await h.service.requestAutoDeploy("known", "webhook")).toBe(
			"started",
		);
		const latest = h.service.store.latestRevision(row.id);
		await over(latest?.jobId ?? "");
		expect(revision(row, 2)).toMatchObject({
			result: "succeeded",
			trigger: "webhook",
		});
	});

	test("a failed deploy and a crash loop show in attention", async () => {
		const row = await make("sad", PRIVILEGED);
		const failed = await h.service.deploy({
			name: "sad",
			opId: opId(),
			acknowledge: [],
			shown: await shownBy(h.service, "sad"),
		});
		await over(failed.jobId);
		const items = computeStackAttention(await h.service.list());
		expect(items).toEqual([
			expect.objectContaining({
				id: "stack-deploy-failed:sad",
				level: "error",
				href: "/docker/sad/deployments",
			}),
		]);
		void row;
		const [stack] = await h.service.list();
		const crashing = computeStackAttention([
			{
				...(stack as NonNullable<typeof stack>),
				state: "crashloop",
				restarts10m: 4,
			},
		]);
		expect(crashing.map((i) => i.title)).toContain("sad is crash looping");
	});
});

describe("rollback", () => {
	test("rollback to r1 deploys r1's compose, its plain variables and pins its digests", async () => {
		const row = await make("back");
		h.service.env.set("back", "MODE", "plain", "one");
		await deploy("back");
		const r1 = revision(row, 1);
		expect(r1?.envPlain).toEqual({ MODE: "one" });

		await saveCompose("back", SIMPLE_COMPOSE.replace("1.36", "1.37"));
		h.service.env.set("back", "MODE", "plain", "two");
		await deploy("back");
		expect(revision(row, 2)?.composeText).toContain("1.37");

		const back = await h.service.rollback({
			name: "back",
			rev: 1,
			opId: opId(),
		});
		await over(back.jobId);
		const r3 = revision(row, back.rev);
		expect(r3).toMatchObject({ trigger: "rollback", result: "succeeded" });
		expect(r3?.composeText).toBe(r1?.composeText);
		expect(r3?.envPlain).toEqual({ MODE: "one" });
		const digest = r1?.images[0]?.digest;
		expect(r3?.overrideText).toContain(`busybox@${digest}`);
		const l = h.service.layoutOf(row);
		expect(readFileSync(l.composeFile, "utf8")).toBe(r1?.composeText);
		expect(readFileSync(l.stackEnv, "utf8")).toContain("one");
		expect(h.service.store.byName("back")?.deployedRev).toBe(back.rev);
		// the draft in the editor is left alone: the owner's newer edit is not lost
		expect((await h.service.composeGet("back")).text).toContain("1.37");
	});

	test("rollback to a revision that never succeeded, or to none, is refused", async () => {
		const row = await make("nope", PRIVILEGED);
		const failed = await h.service.deploy({
			name: "nope",
			opId: opId(),
			acknowledge: [],
		});
		await over(failed.jobId);
		await expect(
			h.service.rollback({ name: "nope", rev: 1, opId: opId() }),
		).rejects.toMatchObject({ code: "INVALID" });
		await expect(
			h.service.rollback({ name: "nope", rev: 9, opId: opId() }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		expect(h.service.store.maxRev(row.id)).toBe(1);
	});

	test("a rollback re-acknowledges only what that revision was deployed with", async () => {
		const row = await make("risk", PRIVILEGED);
		await deploy("risk", ["privileged"]);
		await saveCompose("risk", SIMPLE_COMPOSE);
		await deploy("risk");
		const back = await h.service.rollback({
			name: "risk",
			rev: 1,
			opId: opId(),
		});
		await over(back.jobId);
		expect(revision(row, back.rev)).toMatchObject({
			result: "succeeded",
			risks: ["privileged"],
		});
	});

	test("changing the LAN access takes the stack down before the next deploy", async () => {
		const row = await make("lan");
		await deploy("lan");
		const down = vi.spyOn(h.host.docker.compose, "down");
		await h.service.updateSettings({
			name: "lan",
			patch: { lanAccess: true },
		} as never);
		const next = await h.service.deploy({
			name: "lan",
			opId: opId(),
			acknowledge: [],
		});
		await over(next.jobId);
		expect(down).toHaveBeenCalledTimes(1);
		expect(jobLog(next.jobId).join("\n")).toContain(
			"taking the stack down first",
		);
		expect(revision(row, 2)).toMatchObject({
			lanAccess: true,
			result: "succeeded",
		});
		expect(revision(row, 2)?.overrideText).toContain("172.29.0.0/24");
		// a deploy with the same setting does not
		await deploy("lan");
		expect(down).toHaveBeenCalledTimes(1);
	});
});

describe("settle", () => {
	test("startup records a finished job's revision as succeeded, from the job's result", async () => {
		const row = await make("late");
		const { jobId, rev } = await deploy("late");
		// the job's own write did not happen: the revision is still running
		h.service.store.updateRevision(row.id, rev, {
			result: "running",
			images: [],
		});
		h.service.store.update(row.id, { deployedRev: null }, h.now.value);
		await h.service.settleAtStart();
		expect(revision(row, rev)).toMatchObject({ result: "succeeded", jobId });
		expect(revision(row, rev)?.images).toHaveLength(1);
		expect(h.service.store.byName("late")?.deployedRev).toBe(rev);
	});

	test("a revision whose job vanished is interrupted, never failed", async () => {
		const row = await make("lost");
		h.service.store.insertRevision({
			stackId: row.id,
			rev: 1,
			at: h.now.value,
			trigger: "manual",
			message: "",
			commit: null,
			composeText: SIMPLE_COMPOSE,
			composeSha256: "0".repeat(64),
			envPlain: {},
			secretKeys: [],
			overrideText: null,
			images: [],
			risks: [],
			riskKeys: [],
			lanAccess: false,
			result: "running",
			durationMs: null,
			note: null,
			jobId: "nonexistent12",
			filesCommit: null,
			filesChanged: null,
			filesNote: null,
		});
		await h.service.settleAtStart();
		expect(revision(row, 1)).toMatchObject({ result: "interrupted" });
		expect(h.service.store.byName("lost")?.deployedRev).toBeNull();
	});

	// the start no longer waits for hooks that ask a silent Docker, so a deploy asked for meanwhile watches its own job; taken
	// into this list too, it would be ended twice
	test("at a start the deploys that still run are taken before anything is waited for", async () => {
		const row = await make("slowhooks");
		await deploy("slowhooks");
		h.service.store.updateRevision(row.id, 1, { result: "running" });
		let asked = 0;
		const active = h.jobs.activeParams.bind(h.jobs);
		h.jobs.activeParams = (kind) => {
			if (kind === "stack.deploy") asked++;
			return active(kind);
		};
		let release = () => {};
		let waiting = false;
		h.service.onDeployed(
			() =>
				new Promise<void>((resolve) => {
					waiting = true;
					release = resolve;
				}),
		);
		const settled = h.service.settleAtStart();
		// at the call itself: later the list may ask again
		expect(asked).toBe(1);
		await waitFor(() => waiting, "the hook");
		release();
		await settled;
	});

	// a delete that waits for a silent Docker must not put off the rows: the start answers meanwhile, and a deploy asked for
	// then has its row before it has its job, which settling would take for a deploy that was lost
	test("a deploy started while a delete of the start waits for Docker is not taken for a lost one", async () => {
		const gone = await make("goneapp");
		const row = await make("fresh");
		h.db
			.insert(job)
			.values({
				id: "delete000001",
				kind: "stack.delete",
				state: "succeeded",
				target: "goneapp",
				params: { stackId: gone.id },
				createdAt: h.now.value,
				updatedAt: h.now.value,
				runner: "in-process",
			})
			.run();
		let answer = () => {};
		let waiting = false;
		h.service.onDeleted(
			() =>
				new Promise<void>((resolve) => {
					waiting = true;
					answer = resolve;
				}),
		);
		// the deploy's job is still being started (on a real host: a unit) when the delete goes on
		let startJob = () => {};
		let starting = false;
		const start = h.jobs.start.bind(h.jobs);
		h.jobs.start = async (kind, params) => {
			starting = true;
			await new Promise<void>((resolve) => {
				startJob = resolve;
			});
			return start(kind, params);
		};
		const settled = h.service.settleAtStart();
		await waitFor(() => waiting, "the delete");
		const asked = deploy("fresh");
		await waitFor(() => starting, "the job of the deploy");
		answer();
		await settled;
		startJob();
		await asked;

		expect(revision(row, 1)).toMatchObject({ result: "succeeded" });
		expect(h.service.store.byName("fresh")?.deployedRev).toBe(1);
		expect(h.service.store.byName("goneapp")).toBeNull();
	});

	// the rows are written first: a hook that is not told then is never told, no later start finds that deploy again
	test("a delete of the start that fails does not lose the word of a deploy that ended while neod was down", async () => {
		const gone = await make("goneapp");
		const row = await make("ended");
		await deploy("ended");
		await waitFor(() => revision(row, 1)?.result === "succeeded", "the deploy");
		h.db
			.update(stackRevision)
			.set({ result: "running" })
			.where(eq(stackRevision.stackId, row.id))
			.run();
		h.db
			.insert(job)
			.values({
				id: "delete000001",
				kind: "stack.delete",
				state: "succeeded",
				target: "goneapp",
				params: { stackId: gone.id },
				createdAt: h.now.value,
				updatedAt: h.now.value,
				runner: "in-process",
			})
			.run();
		vi.spyOn(h.service.store, "delete").mockImplementation(() => {
			throw new Error("database is locked");
		});
		const told: string[] = [];
		h.service.onDeployed((stack) => {
			told.push(stack.name);
		});

		await h.service.settleAtStart();

		expect(told).toContain("ended");
	});

	test("the onDeployed hooks run after a succeeded deploy and not after a failed one", async () => {
		const row = await make("announce");
		const seen: number[] = [];
		h.service.onDeployed((_stack, rev) => {
			seen.push(rev.rev);
		});
		await deploy("announce");
		await waitFor(() => seen.length === 1, "the hook");
		await saveCompose("announce", PRIVILEGED);
		const failed = await h.service.deploy({
			name: "announce",
			opId: opId(),
			acknowledge: [],
		});
		await over(failed.jobId);
		await new Promise((r) => setTimeout(r, 50));
		expect(seen).toEqual([1]);
		void row;
	});
});

describe("actions", () => {
	test("stop, start, restart, down and up work on a deployed stack; down keeps the volumes", async () => {
		const row = await make("act");
		await deploy("act");
		const run = async (
			action: "stop" | "start" | "restart" | "down" | "up",
		) => {
			const { jobId } = await h.service.action({
				name: "act",
				action,
				opId: opId(),
			});
			await over(jobId);
			expect(
				h.jobs.get(jobId)?.state,
				`${action}: ${h.jobs.get(jobId)?.message}`,
			).toBe("succeeded");
			return jobLog(jobId);
		};
		const states = async () =>
			(await h.host.docker.containers({ project: "act", all: true })).map(
				(c) => c.state,
			);
		const log = await run("stop");
		expect(log[0]).toMatch(/ 'stop'$/);
		expect(await states()).toEqual(["exited"]);
		await run("start");
		expect(await states()).toEqual(["running"]);
		await run("restart");
		expect(await states()).toEqual(["running"]);
		await run("down");
		expect(await states()).toEqual([]);
		await run("up");
		expect(await states()).toEqual(["running"]);
		expect(h.service.store.byName("act")?.deployedRev).toBe(1);
		void row;
	});

	test("an action on a stack that was never deployed fails clearly, and a busy stack refuses a second one", async () => {
		await make("fresh");
		const { jobId } = await h.service.action({
			name: "fresh",
			action: "restart",
			opId: opId(),
		});
		await over(jobId);
		expect(h.jobs.get(jobId)).toMatchObject({
			state: "failed",
			message: "the stack has not been deployed yet",
		});

		await make("slow");
		await deploy("slow");
		const compose = h.host.docker.compose;
		const real = compose.action.bind(compose);
		let release = () => {};
		const wait = new Promise<void>((resolve) => {
			release = resolve;
		});
		compose.action = async (p, verb, o) => {
			await wait;
			return real(p, verb, o);
		};
		const first = await h.service.action({
			name: "slow",
			action: "restart",
			opId: opId(),
		});
		await expect(
			h.service.action({ name: "slow", action: "stop", opId: opId() }),
		).rejects.toMatchObject({ code: "CONFLICT" });
		release();
		await over(first.jobId);
	});

	test("delete keeps volumes unless asked", async () => {
		const row = await make(
			"vols",
			"services:\n  web:\n    image: busybox:1.36\n    volumes:\n      - data:/data\nvolumes:\n  data: {}\n",
		);
		await deploy("vols");
		const keep = await h.service.delete({
			name: "vols",
			confirm: "vols",
			removeVolumes: false,
			removeProjectDir: false,
			opId: opId(),
		});
		await h.jobs.ended(keep.jobId);
		await waitFor(
			() => h.service.store.byName("vols") === null,
			"the row to go",
		);
		const names = (await h.host.docker.volumes()).map((v) => v.name);
		expect(names.some((n) => n.includes("vols_data"))).toBe(true);
		void row;
	});
});

describe("why a start failed", () => {
	test("the failure message is the reason line of Compose's output, not its first line", async () => {
		const row = await make("why");
		h.host.docker.compose.up = async (_p, o) => {
			o.onLine("Network why_default Creating");
			o.onLine("Container why-web-1 Started");
			o.onLine("container why-web-1 is unhealthy");
			throw new Error("Network why_default Creating");
		};
		const result = await h.service.deploy({
			name: "why",
			opId: opId(),
			acknowledge: [],
		});
		await over(result.jobId);
		expect(h.jobs.get(result.jobId)?.message).toBe(
			"container why-web-1 is unhealthy",
		);
		expect(revision(row, 1)?.note).toBe("container why-web-1 is unhealthy");
	});

	test("without a reason line the error stays as it was", () => {
		expect(
			whyItFailed(["Network x Creating", "Container x Started"]),
		).toBeNull();
		expect(
			whyItFailed(["a", 'service "web" didn\'t complete: exit code 3']),
		).toMatch(/exit code 3/);
	});

	test("deleting a stack and its folder lets the unit write the folder that holds it", async () => {
		const { stackDeleteJob } = await import("../jobs/kinds/stack-delete.js");
		const params = {
			stack: "x",
			stackId: "aaaaaaaaaaaa",
			sourceKind: "inline" as const,
			projectDir: "/srv/stacks/x",
			composeFile: "/srv/stacks/x/compose.yaml",
			neoDir: "/var/lib/neo/stacks/aaaaaaaaaaaa",
			projectsRoot: "/srv/stacks",
			removeVolumes: false,
			removeProjectDir: true,
		};
		expect(stackDeleteJob.readWritePaths?.(params as never)).toEqual([
			"/srv/stacks",
		]);
		expect(
			stackDeleteJob.readWritePaths?.({
				...params,
				removeProjectDir: false,
			} as never),
		).toEqual([]);
	});
});
