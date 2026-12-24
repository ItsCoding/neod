import {
	existsSync,
	lstatSync,
	mkdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { NeoError } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { stackPendingChange } from "../db/schema.js";
import { Publishing } from "../publishing/service.js";
import {
	BOX_ADDRESS,
	type BoxHarness,
	boxHarness,
	boxInput,
} from "./box-test-support.js";
import { ProxyIpam } from "./ipam.js";
import { leaks, PLANTED } from "./secrets-test-support.js";
import { inlineInput, opId, shownBy, waitFor } from "./test-support.js";

// A stack on another box, from `create` to a settled deploy, and what is refused for it.

let t: BoxHarness;

beforeEach(async () => {
	t = await boxHarness();
});
afterEach(async () => {
	await t.close();
});

const service = () => t.h.service;
const rowOf = (name = "web") => {
	const row = service().store.byName(name);
	if (!row) throw new Error("no stack");
	return row;
};
const deploy = async (name = "web", acknowledge: never[] = []) => {
	const started = await service().deploy({
		name,
		opId: opId(),
		acknowledge,
		shown: await shownBy(service(), name),
	});
	await waitFor(
		() =>
			service().store.revision(rowOf(name).id, started.rev)?.result !==
			"running",
		"the revision is settled",
	);
	await waitFor(
		() => t.h.jobs.get(started.jobId)?.state !== "running",
		"the job is over",
	);
	return {
		job: t.h.jobs.get(started.jobId),
		revision: service().store.revision(rowOf(name).id, started.rev),
		jobId: started.jobId,
	};
};

describe("a stack on another box", () => {
	test("is made without a folder here, deploys there and is shown with its box", async () => {
		await service().create(
			boxInput("web", {
				env: [{ key: "TOKEN", value: "neo-secret-value-42", kind: "secret" }],
			}),
		);
		expect(rowOf().box).toBe("box-00000b02");
		expect(existsSync(join(t.h.dirs.projects, "web"))).toBe(false);

		const done = await deploy();
		expect(done.revision).toMatchObject({ result: "succeeded" });
		expect(done.revision?.images).toHaveLength(1);
		expect(done.job).toMatchObject({ state: "succeeded", progress: 100 });
		expect(t.h.jobs.row(done.jobId)).toMatchObject({
			box: "box-00000b02",
			remote: "pending",
		});
		expect(t.stacks.ups).toEqual(["web"]);
		// the box has the stack's files; this server keeps no state folder for it
		expect(existsSync(join(t.h.dirs.state, rowOf().id))).toBe(false);
		expect(
			readFileSync(
				join(t.stacks.deps.roots.state, rowOf().id, "secrets.env"),
				"utf8",
			),
		).toContain("neo-secret-value-42");
		const log = t.h.jobs.logLines(done.jobId, 0, 500, true).lines.join("\n");
		expect(log).toContain("On box-2:");
		expect(log).not.toContain("neo-secret-value-42");

		const [view] = await service().list();
		expect(view).toMatchObject({
			box: "box-00000b02",
			notBackedUp: true,
			state: "running",
			containers: { up: 1, total: 1 },
		});
		// its containers are not this server's
		expect(
			await t.h.host.docker.containers({ project: "web", all: true }),
		).toEqual([]);
		// the box forgets the job once it is settled
		await waitFor(
			async () => (await t.box.remoteDocker.stacks.list()).length === 0,
			"the job is forgotten",
		);
	});

	test("away: shown as last seen, never running, and takes no deploy", async () => {
		await service().create(boxInput("web"));
		await deploy();
		await t.h.host.dockers.remote.containers({ all: true });
		t.box.setAway(true);
		await waitFor(() => t.box.connection.state.link !== "online", "away");
		const [view] = await service().list();
		expect(view).toMatchObject({ containers: { up: 0 } });
		expect(view?.offlineSince).toBeTypeOf("number");
		await expect(deploy()).rejects.toMatchObject({
			message: "box-2 is offline.",
		});
	});

	test("its containers in the detail say which box they are on, and when it is away", async () => {
		await service().create(boxInput("web"));
		await deploy();
		await t.h.host.dockers.remote.containers({ all: true });
		const there = await service().get("web");
		expect(there?.containerList).toEqual([
			expect.objectContaining({ box: "box-00000b02", offline: false }),
		]);
		t.box.setAway(true);
		await waitFor(() => t.box.connection.state.link !== "online", "away");
		const gone = await service().get("web");
		expect(gone?.containerList).toEqual([
			expect.objectContaining({
				box: "box-00000b02",
				offline: true,
				seenAt: expect.any(Number),
			}),
		]);
	});

	test("the list and the detail do not wait for the box's numbers", async () => {
		const stats = t.stacks.docker.stats.bind(t.stacks.docker);
		let release = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		t.stacks.docker.stats = async () => {
			await gate;
			return await stats();
		};
		await service().create(boxInput("web"));
		await deploy();
		const [view] = await service().list();
		expect(view).toMatchObject({ state: "running", memoryBytes: null });
		const detail = await service().get("web");
		expect(detail?.containerList[0]?.memoryBytes).toBeNull();
		release();
		// the numbers that arrived are shown, and asked for again once they are old
		await waitFor(async () => {
			t.h.now.value += 10_000;
			const [next] = await service().list();
			return next?.memoryBytes !== null;
		}, "the numbers");
	});

	test("a box that gives no numbers is not asked again by every list", async () => {
		let asked = 0;
		t.stacks.docker.stats = async () => {
			asked++;
			throw new Error("no numbers");
		};
		await service().create(boxInput("web"));
		await deploy();
		await service().list();
		await waitFor(() => asked > 0, "the first question");
		// the answer is on its way back
		await new Promise((done) => setTimeout(done, 100));
		const before = asked;
		await new Promise((done) => setTimeout(done, 100));
		await service().list();
		await service().get("web");
		await new Promise((done) => setTimeout(done, 100));
		expect(asked).toBe(before);
		// later it is asked once more
		t.h.now.value += 10_000;
		await service().list();
		await waitFor(() => asked > before, "the next question");
	});

	test("its direct port is compared with the same computer's only, and its address is the box's", async () => {
		await service().create(boxInput("web"));
		service().store.update(
			rowOf().id,
			{ direct: { service: "web", containerPort: 80, hostPort: 18080 } },
			t.h.now.value,
		);
		t.stacks.listening.add(18080);
		const busy = await deploy();
		expect(busy.revision).toMatchObject({ result: "failed" });
		expect(busy.revision?.note).toContain("18080");
		t.stacks.listening.clear();
		await expect(deploy()).resolves.toMatchObject({
			revision: { result: "succeeded" },
		});
		expect(service().boxAddress(rowOf())).toBe(BOX_ADDRESS);
	});

	test.each([
		[
			"a folder of the host",
			"services:\n  web:\n    image: traefik/whoami:latest\n    volumes:\n      - /etc:/e\n",
			"only use its own folder",
		],
		[
			"a build",
			"services:\n  web:\n    build: .\n",
			"Building images on box-2",
		],
		[
			"an env_file",
			"services:\n  web:\n    image: traefik/whoami:latest\n    env_file: ./web.env\n",
			"cannot read an env_file",
		],
	])(
		"%s is refused here, before anything is sent",
		async (_what, compose, text) => {
			await service().create(boxInput("web", { compose }));
			const done = await deploy();
			expect(done.revision).toMatchObject({ result: "failed" });
			expect(done.revision?.note).toContain(text);
			expect(t.h.jobs.row(done.jobId)?.remote).toBeNull();
			expect(t.stacks.ups).toEqual([]);
			expect(await t.box.remoteDocker.stacks.list()).toEqual([]);
			const check = await service().validate({
				name: "web" as never,
				text: compose,
			});
			expect(check.ok).toBe(false);
		},
	);

	test.each([
		[
			"an env_file",
			"services:\n  web:\n    image: traefik/whoami:latest\n    env_file: .env.web\n",
			"cannot read an env_file",
		],
		[
			"a file to extend",
			"services:\n  web:\n    extends:\n      file: other.yaml\n      service: web\n",
			"only use its own folder",
		],
	])(
		"%s that is not here is refused in this server's words, not in Compose's",
		async (_what, compose, words) => {
			// what Compose says on a computer whose folder for the check holds the compose file only
			const config = t.h.host.docker.compose.config;
			t.h.host.docker.compose.config = async (project, opts) => {
				const text = readFileSync(project.files[0] ?? "", "utf8");
				if (text.includes("env_file") || text.includes("extends"))
					throw new NeoError("INVALID", "open /tmp/x/other: no such file");
				return await config(project, opts);
			};
			await service().create(boxInput("web", { compose }));
			const check = await service().validate({
				name: "web" as never,
				text: compose,
			});
			expect(check.ok).toBe(false);
			expect(check.issues.map((i) => i.message)).toEqual([
				expect.stringContaining(words),
			]);
			const done = await deploy();
			expect(done.revision).toMatchObject({ result: "failed" });
			expect(done.revision?.note).toContain(words);
			expect(t.stacks.ups).toEqual([]);
		},
	);

	test("privileged needs the same acknowledgement as here, naming the box", async () => {
		await service().create(
			boxInput("web", {
				compose:
					"services:\n  web:\n    image: traefik/whoami:latest\n    privileged: true\n",
			}),
		);
		const first = await deploy();
		expect(first.revision?.note).toMatch(
			/^acknowledge .*privileged.*\(on box-2\)$/,
		);
		const done = await deploy("web", ["privileged"] as never[]);
		expect(done.revision).toMatchObject({
			result: "succeeded",
			risks: ["privileged"],
		});
	});

	const RECORDER =
		"services:\n  web:\n    image: traefik/whoami:latest\n    privileged: true\n";
	const save = async (text: string) => {
		const current = await service().composeGet("web");
		await service().composeSave({
			name: "web",
			text,
			baseSha256: current.sha256,
		});
	};

	test("what was allowed there stays allowed: only what a change adds needs a tick", async () => {
		await service().create(boxInput("web", { compose: RECORDER }));
		await deploy("web", ["privileged"] as never[]);
		// the same file again, by hand: nothing to tick
		expect((await deploy()).revision).toMatchObject({ result: "succeeded" });

		await save(`${RECORDER}    pid: host\n`);
		const check = await service().validate({
			name: "web",
			text: `${RECORDER}    pid: host\n`,
		});
		expect(check.allowed).toEqual(["privileged|web|true"]);
		expect((await deploy()).revision?.note).toBe(
			"acknowledge pid_host (on box-2)",
		);
		expect(
			(await deploy("web", ["pid_host"] as never[])).revision,
		).toMatchObject({ result: "succeeded", risks: ["privileged", "pid_host"] });
	});

	// the state of this server holds no model of an app on another box: it is made again from the deployed revision
	test("an approval of an older neod counts for what that revision asks for, and no more", async () => {
		const network = (parent: string) =>
			`services:\n  web:\n    image: traefik/whoami:latest\n    networks: [lan]\nnetworks:\n  lan:\n    driver: macvlan\n    driver_opts:\n      parent: ${parent}\n`;
		await service().create(boxInput("web", { compose: network("eth0") }));
		await deploy("web", ["network_driver"] as never[]);
		const older = [
			"network_driver|(project)|lan:driver=macvlan",
			"network_driver|(project)|lan:opts=parent",
		];
		service().store.updateRevision(rowOf().id, 1, { riskKeys: older });
		expect((await deploy()).revision).toMatchObject({ result: "succeeded" });

		service().store.updateRevision(rowOf().id, 2, { riskKeys: older });
		await save(network("eth1"));
		expect((await deploy()).revision?.note).toBe(
			"acknowledge network_driver (on box-2)",
		);
	});

	// this server decides: its key makes the hashes, and the box gets no say in them
	test("its keys are the ones this server's check makes, and spell no password", async () => {
		const compose = `services:\n  web:\n    image: traefik/whoami:latest\n    logging:\n      driver: syslog\n      options:\n        syslog-address: tcp://logger:${PLANTED}@192.168.1.9:514\n    networks: [lan]\nnetworks:\n  lan:\n    driver: macvlan\n    driver_opts:\n      parent: eth0\n      com.example.password: ${PLANTED}\n`;
		await service().create(boxInput("web", { compose }));
		const check = await service().validate({ name: "web", text: compose });
		const done = await deploy("web", ["network_driver"] as never[]);
		expect(done.revision).toMatchObject({ result: "succeeded" });
		expect(done.revision?.riskKeys).toEqual(check.riskKeys);
		expect(
			leaks(
				JSON.stringify([
					check.riskKeys,
					done.revision?.riskKeys,
					done.job,
					t.h.jobs.logLines(done.jobId, 0, 5000, true),
					await service().get("web"),
				]),
			),
		).toEqual([]);
	});

	test("an older approval does not cover a value that a secret has changed since", async () => {
		const compose =
			// biome-ignore lint/suspicious/noTemplateCurlyInString: compose syntax
			"services:\n  web:\n    image: traefik/whoami:latest\n    networks: [lan]\nnetworks:\n  lan:\n    driver: macvlan\n    driver_opts:\n      parent: ${PARENT}\n";
		const parent = (value: string) =>
			service().env.setMany("web", [{ key: "PARENT", value, kind: "secret" }]);
		await service().create(boxInput("web", { compose }));
		parent("eth0");
		await deploy("web", ["network_driver"] as never[]);
		service().store.updateRevision(rowOf().id, 1, {
			riskKeys: [
				"network_driver|(project)|lan:driver=macvlan",
				"network_driver|(project)|lan:opts=parent",
			],
		});
		// secrets are not kept per revision: what eth0 was cannot be known any more, so the owner is asked
		parent("eth1");
		expect((await deploy()).revision?.note).toBe(
			"acknowledge network_driver (on box-2)",
		);
	});

	test.each([
		["as shown: it runs there", undefined, "succeeded", ["web"]],
		// the code was ticked, the capability was not the one shown
		["a variable asks for more: it waits", "SYS_ADMIN", "needs-approval", []],
	])(
		"the ticks of Review travel with create to another box; %s",
		async (_what, cap, result, ups) => {
			const compose =
				// biome-ignore lint/suspicious/noTemplateCurlyInString: compose syntax
				"services:\n  web:\n    image: traefik/whoami:latest\n    cap_add:\n      - ${CAP-NET_ADMIN}\n";
			const check = await service().validate({
				text: compose,
				source: { kind: "inline" },
				box: "box-00000b02" as never,
			});
			const { jobId } = await service().create(
				boxInput("web", {
					compose,
					deploy: true,
					env: cap ? [{ key: "CAP", value: cap, kind: "plain" }] : [],
					review: {
						acknowledge: ["cap_add"],
						riskKeys: check.riskKeys ?? [],
					},
				}),
			);
			await waitFor(
				() => service().store.revision(rowOf().id, 1)?.result !== "running",
				"the revision is settled",
			);
			await waitFor(
				() => t.h.jobs.get(jobId ?? "")?.state !== "running",
				"the job is over",
			);
			expect(service().store.revision(rowOf().id, 1)?.result).toBe(result);
			// nothing was handed to the box before the owner allowed it
			expect(t.stacks.ups).toEqual(ups);
		},
	);

	test.each([
		[
			"git",
			{ source: { kind: "git" }, compose: undefined },
			"from git or a folder",
		],
		[
			"an internal name",
			{ internal: { service: "web", port: 80 } },
			"Web addresses",
		],
	])("%s is refused at create", async (_what, over, text) => {
		await expect(
			service().create(boxInput("web", over as never)),
		).rejects.toThrow(text);
		expect(service().store.byName("web")).toBeNull();
	});

	test("a name that runs on the box already is refused at create", async () => {
		await expect(service().create(boxInput("uptime"))).rejects.toMatchObject({
			code: "CONFLICT",
		});
		expect(service().store.byName("uptime")).toBeNull();
	});

	// the log view and Disk know a compose project by its name: this server's and an app of a box must not share one
	test("a name of a compose project or a folder of this server is refused at create", async () => {
		await expect(service().create(boxInput("jellyfin"))).rejects.toMatchObject({
			code: "CONFLICT",
			message:
				"a compose project named jellyfin already runs on neo-host; pick another name",
		});
		mkdirSync(join(t.h.dirs.projects, "old"), { recursive: true });
		t.stacks.deps.roots.projects = join(t.stacks.base, "projects");
		await expect(service().create(boxInput("old"))).rejects.toMatchObject({
			code: "CONFLICT",
			message: `The folder ${join(t.h.dirs.projects, "old")} already exists`,
		});
		expect(service().store.byName("jellyfin")).toBeNull();
		expect(service().store.byName("old")).toBeNull();
	});

	test("what comes later is refused, and nothing happens here or there", async () => {
		await service().create(boxInput("web"));
		await deploy();
		for (const attempt of [
			() => service().requestAutoDeploy("web", "image-update"),
			() => service().deployImageUpdate("web"),
			() =>
				service().updateSettings({
					name: "web" as never,
					patch: { hooks: { pre: "true", post: "" } },
				}),
			() =>
				service().updateSettings({
					name: "web" as never,
					patch: { lanAccess: true },
				}),
			() => service().project("web"),
		])
			await expect((async () => attempt())()).rejects.toThrow(/box-2|neo-host/);
		expect(t.h.jobs.list({ kind: "stack.delete" })).toEqual([]);
		expect(t.h.jobs.list({ kind: "stack.action" })).toEqual([]);
		expect(await t.stacks.docker.containers({ project: "web" })).toHaveLength(
			1,
		);
	});

	test("a container that stops on the box shows without anybody asking", async () => {
		await service().create(boxInput("web"));
		await deploy();
		await service().start();
		await new Promise((resolve) => setTimeout(resolve, 500));
		const states: string[] = [];
		service().events.on("change", (event) => {
			if (event.kind === "upsert") states.push(event.stack.state);
		});
		const [container] = await t.stacks.docker.containers({ project: "web" });
		await t.stacks.docker.containerAction(container?.id as string, "stop");
		await waitFor(() => states.includes("stopped"), "the change is told");
	});

	test("an edit is kept here and deployed there", async () => {
		await service().create(boxInput("web"));
		await deploy();
		const got = await service().composeGet("web");
		await service().composeSave({
			name: "web" as never,
			baseSha256: got.sha256,
			text: `${got.text}    command: two\n`,
		});
		expect(existsSync(join(t.h.dirs.projects, "web", "compose.yaml"))).toBe(
			true,
		);
		const onBox = () =>
			readFileSync(join(t.h.dirs.projects, "web", "compose.yaml"), "utf8");
		// the box's folder (the same path as here) is written by a deploy, never by the save
		expect(onBox()).not.toContain("command: two");
		await deploy();
		expect(
			readFileSync(join(t.h.dirs.projects, "web", "compose.yaml"), "utf8"),
		).toContain("command: two");
	});

	describe("a rollback that does not start there", () => {
		const folder = () => join(t.h.dirs.projects, "web");
		const read = (name: string) => readFileSync(join(folder(), name), "utf8");
		async function twoRevisions() {
			await service().create(boxInput("web"));
			await deploy();
			writeFileSync(join(folder(), "added.txt"), "after r1");
			const got = await service().composeGet("web");
			await service().composeSave({
				name: "web" as never,
				baseSha256: got.sha256,
				text: `${got.text}    command: two\n`,
			});
			await deploy();
		}
		/** The rollback to r1 whose `up` does `during` and then fails. */
		async function failing(during: () => void = () => {}) {
			const { up } = t.stacks.docker.compose;
			t.stacks.docker.compose.up = async () => {
				during();
				throw new Error("a service did not become healthy");
			};
			const back = await service().rollback({
				name: "web" as never,
				rev: 1,
				opId: opId(),
			});
			const revision = () => service().store.revision(rowOf().id, back.rev);
			await waitFor(
				() => revision()?.result !== "running",
				"the revision is settled",
			);
			t.stacks.docker.compose.up = up;
			expect(revision()?.result).toBe("failed");
			return revision();
		}

		test("leaves the box's files as they were (I-8)", async () => {
			await twoRevisions();
			await failing();
			expect(read("added.txt")).toBe("after r1");
			expect(read("compose.yaml")).toContain("command: two");
		});

		test("puts back no compose.yaml that was a link", async () => {
			await twoRevisions();
			const target = join(t.h.dirs.base, "elsewhere.txt");
			writeFileSync(target, "not of this stack");
			rmSync(join(folder(), "compose.yaml"));
			symlinkSync(target, join(folder(), "compose.yaml"));
			await failing();
			expect(lstatSync(join(folder(), "compose.yaml")).isFile()).toBe(true);
			expect(read("compose.yaml")).not.toContain("not of this stack");
			expect(read("added.txt")).toBe("after r1");
		});

		test("says so when the files could not be put back, and a later deploy ends it", async () => {
			await twoRevisions();
			const failed = await failing(() => {
				mkdirSync(join(folder(), "added.txt"));
				writeFileSync(join(folder(), "added.txt", "x"), "in the way");
			});
			expect(failed?.note).toContain("did not become healthy");
			expect(failed?.note).toContain("could not be put back");
			const note = join(t.stacks.deps.roots.state, rowOf().id, "rollback.json");
			expect(existsSync(note)).toBe(true);
			expect((await deploy()).revision?.result).toBe("succeeded");
			expect(existsSync(note)).toBe(false);
		});
	});
});

describe("the direct port of an app on another box", () => {
	let publishing: Publishing;
	beforeEach(() => {
		publishing = new Publishing({
			db: t.h.db,
			stacks: service(),
			gateway: undefined,
			ipam: new ProxyIpam(t.h.db, "172.30.0.0/16"),
			docker: t.h.host.docker,
			clock: () => t.h.now.value,
			proxySubnet: "172.30.0.0/16",
			lanSubnet: "172.29.0.0/16",
			lanIp: () => "192.168.1.50",
			onError: () => {},
		});
		publishing.start();
	});
	afterEach(() => publishing.stop());

	const wanted = (hostPort: number) => ({
		service: "web",
		containerPort: 80,
		hostPort,
	});
	const set = (name: string, hostPort: number) =>
		publishing.setDirect({ name, enabled: true, ...wanted(hostPort) });
	const listed = async (name: string) =>
		(await service().list()).find((s) => s.name === name);

	test("may be a port neod listens on here, once per box", async () => {
		await service().create(boxInput("web"));
		await service().create(boxInput("two"));
		await expect(set("web", 8080)).resolves.toMatchObject({
			direct: { hostPort: 8080, url: `http://${BOX_ADDRESS}:8080` },
		});
		await expect(set("two", 8080)).rejects.toMatchObject({ code: "CONFLICT" });
		// this server's own apps are still refused neod's ports
		await service().create(inlineInput("here"));
		await expect(set("here", 8080)).rejects.toThrow(/used by neod itself/);
	});

	test("is made with the stack and opened by its first deploy", async () => {
		await service().create(boxInput("web", { direct: wanted(8080) }));
		expect(rowOf().direct).toEqual(wanted(8080));
		expect(await listed("web")).toMatchObject({ directPort: "8080" });
		// nothing was deployed yet, so nothing listens there
		expect((await listed("web"))?.directPending).toBe(true);
		t.stacks.listening.add(8080);
		const busy = await deploy();
		expect(busy.revision?.note).toContain("8080");
		// a first deploy that failed opened nothing either: the port may be another app's
		expect((await listed("web"))?.directPending).toBe(true);
		t.stacks.listening.delete(8080);
		await deploy();
		await waitFor(
			async () => (await listed("web"))?.directPending === undefined,
			"the port is said to be open",
		);
	});

	test("is refused with the stack where it cannot be had, and nothing stays", async () => {
		await service().create(boxInput("web", { direct: wanted(8080) }));
		await expect(
			service().create(boxInput("two", { direct: wanted(8080) })),
		).rejects.toMatchObject({ code: "CONFLICT" });
		await expect(
			service().create(inlineInput("here", { direct: wanted(9000) })),
		).rejects.toMatchObject({ code: "INVALID" });
		await expect(
			service().create(
				boxInput("three", {
					direct: { service: "nope", containerPort: 80, hostPort: 9001 },
				}),
			),
		).rejects.toThrow(/no service named nope/);
		for (const name of ["two", "here", "three"])
			expect(service().store.byName(name)).toBeFalsy();
	});

	test("is said to be waiting until a deploy has opened it", async () => {
		await service().create(boxInput("web"));
		await deploy();
		await set("web", 18081);
		expect(await listed("web")).toMatchObject({ directPending: true });
		await deploy();
		await waitFor(
			() => t.h.db.select().from(stackPendingChange).all().length === 0,
			"the pending change is gone",
		);
		expect((await listed("web"))?.directPending).toBeUndefined();
	});

	test("nothing is done to a stack made again under the name of the one looked at", async () => {
		await service().create(boxInput("web"));
		const old = "0".repeat(12) as never;
		const again = /deleted and made again/;
		await expect(
			service().action({
				name: "web" as never,
				id: old,
				action: "down",
				opId: opId(),
			}),
		).rejects.toThrow(again);
		await expect(
			service().deploy({
				name: "web" as never,
				id: old,
				opId: opId(),
				acknowledge: [],
			}),
		).rejects.toThrow(again);
		await expect(
			service().rollback({
				name: "web" as never,
				id: old,
				rev: 1,
				opId: opId(),
			}),
		).rejects.toThrow(again);
		await expect(
			service().delete({
				name: "web" as never,
				id: old,
				confirm: "web",
				removeVolumes: false,
				removeProjectDir: false,
				opId: opId(),
			}),
		).rejects.toThrow(again);
		expect(t.stacks.ups).toEqual([]);
		expect(service().store.byName("web")).toBeTruthy();
		await expect(
			service().deploy({
				name: "web" as never,
				id: rowOf().id as never,
				opId: opId(),
				acknowledge: [],
				shown: await shownBy(service(), "web"),
			}),
		).resolves.toMatchObject({ rev: 1 });
	});
});
