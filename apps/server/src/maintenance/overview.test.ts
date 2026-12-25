import {
	type AptPackage,
	type AptStatusView,
	type Machine,
	type NeoUpdateState,
	OverviewRow,
	type VmCheckView,
} from "@neo/shared";
import { describe, expect, test } from "vitest";
import { z } from "zod";
import type { ExposureFacts } from "./exposure.js";
import {
	createOverview,
	type OverviewDeps,
	updatesSummary,
} from "./overview.js";

const pkg = (name: string, security = false): AptPackage => ({
	name,
	from: "1",
	to: "2",
	origin: security ? "Debian-Security:13/stable-security" : "Debian:13/stable",
	security,
	sizeBytes: null,
	restarts: null,
});

const emptyFacts: ExposureFacts = {
	hostnames: [],
	stacks: [],
	exposures: [],
	routes: [],
	bridged: [],
	imageStacks: {},
};

const apt = (over: Partial<AptStatusView> = {}): AptStatusView => ({
	available: true,
	running: null,
	lastCheck: { checkedAt: 1, packages: [], keptBack: [], downloadBytes: 0 },
	lastCheckError: null,
	reboot: { required: false, packages: [] },
	securityUpdates: {
		enabled: false,
		byNeo: false,
		installed: false,
		lastRun: null,
	},
	...over,
});

const machine = (id: string, name: string): Machine =>
	({
		id,
		name,
		state: "running",
		ip: "10.0.0.2",
		os: { family: "linux", label: "Debian" },
	}) as Machine;

const view = (m: Machine, over: Partial<VmCheckView> = {}): VmCheckView => ({
	machineId: m.id,
	name: m.name,
	coverage: "ok",
	reason: null,
	collectedAt: 10,
	dataAt: 10,
	listsAgeMs: null,
	updates: [],
	rebootRequired: false,
	upgrade: null,
	...over,
});

function deps(over: Partial<OverviewDeps> = {}): OverviewDeps {
	const machines = [machine("m-b", "bravo"), machine("m-a", "alpha")];
	return {
		apt: { status: async () => apt() },
		machines: () => machines,
		vms: {
			view: (m) => view(m),
			coverage: () => ({ covered: true, reason: null, action: null }),
		},
		exposureFacts: async () => emptyFacts,
		hostname: () => "neo-host",
		...over,
	};
}

const rows = (d: OverviewDeps) => createOverview(d).rows();

describe("host row", () => {
	test("up to date, on the LAN", async () => {
		const [host] = await rows(deps());
		expect(host).toMatchObject({
			kind: "host",
			ref: "host",
			name: "neo-host",
			summary: "Up to date",
			state: "ok",
			exposure: "lan",
			reason: null,
		});
	});

	test("updates with security ones, and a reboot waiting", async () => {
		const [host] = await rows(
			deps({
				apt: {
					status: async () =>
						apt({
							lastCheck: {
								checkedAt: 1,
								packages: [pkg("a", true), pkg("b"), pkg("c")],
								keptBack: [],
								downloadBytes: 0,
							},
							reboot: { required: true, packages: ["linux-image"] },
						}),
				},
			}),
		);
		expect(host).toMatchObject({
			summary: "3 updates (1 security) · reboot waiting",
			state: "security",
		});
		expect((host?.updates as AptPackage[] | undefined)?.length).toBe(3);
	});

	test.each([
		["not-used", " · old kernel still running"],
		["incomplete", " · do not reboot, kernel incomplete"],
		["unreadable", " · /boot cannot be read"],
	] as const)(
		"a kernel hold (%s) is said instead of a waiting reboot",
		async (why, said) => {
			const [host] = await rows(
				deps({
					apt: {
						status: async () =>
							apt({
								reboot: { required: true, packages: ["linux-image"] },
								kernelHold: { why, running: "6.12.38", newest: "6.12.48" },
							}),
					},
				}),
			);
			expect(host?.summary).toMatch(new RegExp(`${said}$`));
			expect(host?.summary).not.toContain("reboot waiting");
		},
	);

	const kernel = {
		meta: "linux-image-amd64",
		from: "6.12.38-1",
		to: "6.12.48-1",
		image: "linux-image-6.12.48+deb13-amd64",
		held: null,
	};
	const manual = {
		meta: "linux-image-amd64",
		from: "6.12.38-1",
		to: "6.12.57-1",
	};
	test.each([
		[
			"a security kernel alone",
			{ packages: [], kernels: [kernel] },
			"A security kernel waits",
			"security",
		],
		[
			"a held security kernel beside other updates",
			{
				packages: [pkg("a")],
				kernels: [{ ...kernel, held: "/boot has 20 MB free." }],
			},
			"1 update · a security kernel is held: /boot has 20 MB free",
			"security",
		],
		[
			"a security kernel that is updated in place (one of the packages)",
			{ packages: [pkg("linux-image-amd64", true)], kernels: [kernel] },
			"1 update (1 security)",
			"security",
		],
		[
			"a newer kernel with security fixes under it",
			{ packages: [], manualKernels: [{ ...manual, security: true }] },
			"A newer kernel with security fixes waits: sudo apt upgrade",
			"ok",
		],
		[
			"a newer kernel of the main archive alone, which is no security update",
			{ packages: [], manualKernels: [manual] },
			"A newer kernel waits: sudo apt upgrade",
			"ok",
		],
		[
			"a newer kernel of the main archive beside other updates",
			{ packages: [pkg("a")], manualKernels: [manual] },
			"1 update · a newer kernel waits: sudo apt upgrade",
			"updates",
		],
	])("%s is said in the row", async (_what, check, summary, state) => {
		const [host] = await rows(
			deps({
				apt: {
					status: async () =>
						apt({
							lastCheck: {
								checkedAt: 1,
								keptBack: [],
								downloadBytes: 0,
								...check,
							},
						}),
				},
			}),
		);
		expect(host).toMatchObject({ summary, state });
	});

	test("a very long held reason is cut, so the overview can still be read", async () => {
		const held = `${"x".repeat(399)}.`;
		const found = await rows(
			deps({
				apt: {
					status: async () =>
						apt({
							lastCheck: {
								checkedAt: 1,
								packages: [pkg("a")],
								keptBack: [],
								downloadBytes: 0,
								kernels: [{ ...kernel, held }],
							},
						}),
				},
			}),
		);
		const [host] = z.array(OverviewRow).parse(found);
		expect(host?.summary).toHaveLength(400);
		expect(host?.summary).toMatch(
			/^1 update · a security kernel is held: x+…$/,
		);

		// the reboot hint is never the part that is cut
		const [waiting] = await rows(
			deps({
				apt: {
					status: async () =>
						apt({
							reboot: { required: true, packages: ["linux-image"] },
							lastCheck: {
								checkedAt: 1,
								packages: [pkg("a")],
								keptBack: [],
								downloadBytes: 0,
								kernels: [{ ...kernel, held }],
							},
						}),
				},
			}),
		);
		expect(waiting?.summary).toHaveLength(400);
		expect(waiting?.summary).toMatch(/x… · reboot waiting$/);
	});

	test("updates without a security one are 'updates'", async () => {
		const [host] = await rows(
			deps({
				apt: {
					status: async () =>
						apt({
							lastCheck: {
								checkedAt: 1,
								packages: [pkg("a")],
								keptBack: [],
								downloadBytes: 0,
							},
						}),
				},
			}),
		);
		expect(host).toMatchObject({ state: "updates", summary: "1 update" });
	});

	test("a failed check is failed, never 'up to date', and keeps the earlier list", async () => {
		const [host] = await rows(
			deps({
				apt: {
					status: async () =>
						apt({
							lastCheckError: "apt-get update failed",
							lastCheck: {
								checkedAt: 1,
								packages: [pkg("a")],
								keptBack: [],
								downloadBytes: 0,
							},
						}),
				},
			}),
		);
		expect(host).toMatchObject({
			state: "failed",
			reason: "apt-get update failed",
		});
		expect(host?.summary).toMatch(/last check failed/);
		expect((host?.updates as AptPackage[] | undefined)?.length).toBe(1);
	});

	test("never checked is failed too", async () => {
		const [host] = await rows(
			deps({ apt: { status: async () => apt({ lastCheck: null }) } }),
		);
		expect(host).toMatchObject({ state: "failed", reason: "not checked yet" });
	});

	test("a helper that does not answer is not covered", async () => {
		const [host] = await rows(
			deps({ apt: { status: async () => apt({ available: false }) } }),
		);
		expect(host?.state).toBe("not-covered");
	});

	test("a status that throws becomes a failed row and does not fail the page", async () => {
		const seen: string[] = [];
		const out = await rows(
			deps({
				apt: {
					status: async () => {
						throw new Error("helper timeout");
					},
				},
				onError: (what) => void seen.push(what),
			}),
		);
		expect(out[0]).toMatchObject({ state: "failed", reason: "helper timeout" });
		expect(out.length).toBe(3);
		expect(seen).toEqual(["overview host"]);
	});

	test("the host is public when the panel is published without Access", async () => {
		const [host] = await rows(
			deps({
				exposureFacts: async () => ({
					...emptyFacts,
					hostnames: [
						{
							kind: "panel",
							stackId: null,
							machineId: null,
							enabled: true,
							withAccess: false,
						},
					],
				}),
			}),
		);
		expect(host?.exposure).toBe("public");
	});
});

describe("VM rows", () => {
	test("sorted by name, between the host and the images", async () => {
		const out = await rows(deps());
		expect(out.map((r) => [r.kind, r.name])).toEqual([
			["host", "neo-host"],
			["vm", "alpha"],
			["vm", "bravo"],
		]);
	});

	test("updates, with the exposure of the machine and the time of the data", async () => {
		const m = machine("m-a", "alpha");
		const out = await rows(
			deps({
				machines: () => [m],
				vms: {
					view: () =>
						view(m, {
							updates: [pkg("openssl", true)],
							rebootRequired: true,
							dataAt: 7,
							listsAgeMs: 10_800_000,
						}),
					coverage: () => ({ covered: true, reason: null, action: null }),
				},
				exposureFacts: async () => ({ ...emptyFacts, bridged: ["m-a"] }),
			}),
		);
		expect(out[1]).toMatchObject({
			kind: "vm",
			ref: "m-a",
			state: "security",
			summary: "1 update (1 security) · reboot waiting",
			exposure: "lan",
			dataAt: 7,
			listsAgeMs: 10_800_000,
			rebootRequired: true,
		});
	});

	test.each([
		["not enrolled", "enrol"],
		["stopped", "start"],
		["no address", null],
		["Windows guest", null],
	] as const)("not covered because %s offers %s", async (reason, action) => {
		const m = machine("m-a", "alpha");
		const out = await rows(
			deps({
				machines: () => [m],
				vms: {
					view: () => view(m, { coverage: "not-covered", reason }),
					coverage: () => ({ covered: false, reason, action }),
				},
			}),
		);
		expect(out[1]).toMatchObject({
			state: "not-covered",
			summary: `Not covered: ${reason}`,
			reason,
			action,
			updates: null,
		});
	});

	test("a guest found not to be Debian-based has no action", async () => {
		const m = machine("m-a", "alpha");
		const out = await rows(
			deps({
				machines: () => [m],
				vms: {
					view: () =>
						view(m, {
							coverage: "not-covered",
							reason: "not a Debian-based guest",
						}),
					coverage: () => ({ covered: true, reason: null, action: null }),
				},
			}),
		);
		expect(out[1]).toMatchObject({ state: "not-covered", action: null });
	});

	test("a failed collection is failed, with its reason and the earlier data", async () => {
		const m = machine("m-a", "alpha");
		const out = await rows(
			deps({
				machines: () => [m],
				vms: {
					view: () =>
						view(m, {
							coverage: "failed",
							reason: "couldn't reach alpha: ssh timeout",
							updates: [pkg("a")],
							dataAt: 5,
						}),
					coverage: () => ({ covered: true, reason: null, action: null }),
				},
			}),
		);
		expect(out[1]).toMatchObject({
			state: "failed",
			summary: "couldn't reach alpha: ssh timeout",
			dataAt: 5,
		});
		expect((out[1]?.updates as AptPackage[] | undefined)?.length).toBe(1);
	});
});

describe("image rows", () => {
	const update = (over: Record<string, unknown> = {}) => ({
		checkedAt: 5,
		available: true,
		remoteDigest: "sha256:new",
		error: null,
		...over,
	});

	test("only images with an update (or a failed check) are rows, sorted, with their stacks and containers", async () => {
		const statuses: Record<string, ReturnType<typeof update> | null> = {
			"zeta:1": update(),
			"alpha:1": update({ available: false }),
			"beta:2": update({ available: false, error: "registry timeout" }),
			"gamma:3": null,
			"delta:4": update({ remoteDigest: "sha256:d" }),
		};
		const out = await rows(
			deps({
				machines: () => [],
				images: {
					usedRefs: async () => Object.keys(statuses),
					status: (ref) => statuses[ref] ?? null,
				},
				localDigest: async (ref) => (ref === "zeta:1" ? "sha256:old" : null),
				containerCounts: async () => ({ "zeta:1": 2 }),
				exposureFacts: async () => ({
					...emptyFacts,
					stacks: [{ id: "s1", name: "web", direct: true, lanAccess: false }],
					imageStacks: { "zeta:1": ["web"] },
				}),
			}),
		);
		const images = out.filter((r) => r.kind === "image");
		expect(images.map((r) => r.name)).toEqual(["beta:2", "delta:4", "zeta:1"]);
		expect(images[0]).toMatchObject({
			state: "failed",
			reason: "registry timeout",
		});
		expect(images[2]).toMatchObject({
			state: "updates",
			exposure: "lan",
			updates: {
				ref: "zeta:1",
				localDigest: "sha256:old",
				remoteDigest: "sha256:new",
				usedBy: ["web"],
				containers: 2,
			},
		});
		expect(images[1]?.exposure).toBe("internal");
	});

	// The Maintenance bug (spec 6): after a pull the stored check still says "available" until something re-checks, and the
	// row (so the status and the attention list) stayed. The row compares the stored remote digest with what the host has now.
	test("an image the host already has at the stored remote digest is no row, whatever the stored check says", async () => {
		const out = await rows(
			deps({
				machines: () => [],
				images: {
					usedRefs: async () => ["app:1", "old:1", "multi:1"],
					status: () => update({ remoteDigest: "sha256:new" }),
				},
				localDigest: async (ref) =>
					ref === "app:1" ? "sha256:new" : "sha256:old",
				// every digest the host has of the repository: the check's own rule is "any of them is the remote one"
				localDigests: async (ref) =>
					ref === "multi:1"
						? ["sha256:other", "sha256:new"]
						: [ref === "app:1" ? "sha256:new" : "sha256:old"],
			}),
		);
		expect(out.filter((r) => r.kind === "image").map((r) => r.name)).toEqual([
			"old:1",
		]);
	});

	// Re-checks after a deploy go to the registry, one request at a time with a 15 s limit each: a registry that does not answer
	// must not keep the Maintenance overview, the Dock badge or the changelogs waiting.
	test("an unreachable registry's re-checks are not waited for beyond the cap; the digest comparison still drops a pulled image", async () => {
		const stuck = new Promise<void>(() => undefined);
		const started = Date.now();
		const out = await rows(
			deps({
				machines: () => [],
				imageWaitMs: 30,
				images: {
					usedRefs: async () => ["pulled:1", "behind:1"],
					status: () => update({ remoteDigest: "sha256:new" }),
					idle: () => stuck,
				},
				localDigests: async (ref) =>
					ref === "pulled:1" ? ["sha256:new"] : ["sha256:old"],
			}),
		);
		expect(Date.now() - started).toBeLessThan(2000);
		expect(out.filter((r) => r.kind === "image").map((r) => r.name)).toEqual([
			"behind:1",
		]);
	});

	test("a re-check that finishes in time is waited for (its answer is used)", async () => {
		let stored = update({ remoteDigest: "sha256:new" });
		const out = await rows(
			deps({
				machines: () => [],
				imageWaitMs: 1000,
				images: {
					usedRefs: async () => ["app:1"],
					status: () => stored,
					idle: async () => {
						await new Promise((r) => setTimeout(r, 20));
						stored = update({ available: false });
					},
				},
			}),
		);
		expect(out.filter((r) => r.kind === "image")).toEqual([]);
	});

	test("the local digest of a row is read from the image list once per image", async () => {
		let calls = 0;
		const out = await rows(
			deps({
				machines: () => [],
				images: {
					usedRefs: async () => ["app:1"],
					status: () => update({ remoteDigest: "sha256:new" }),
				},
				localDigests: async () => {
					calls += 1;
					return ["sha256:old"];
				},
			}),
		);
		expect(calls).toBe(1);
		expect(out.find((r) => r.kind === "image")?.updates).toMatchObject({
			localDigest: "sha256:old",
		});
	});

	test("without Docker updates there are no image rows", async () => {
		const out = await rows(deps({ machines: () => [] }));
		expect(out.map((r) => r.kind)).toEqual(["host"]);
	});

	test("a failing source leaves the images out and reports it", async () => {
		const seen: string[] = [];
		const out = await rows(
			deps({
				machines: () => [],
				images: {
					usedRefs: async () => {
						throw new Error("docker down");
					},
					status: () => null,
				},
				onError: (what) => void seen.push(what),
			}),
		);
		expect(out.map((r) => r.kind)).toEqual(["host"]);
		expect(seen).toEqual(["overview images"]);
	});
});

describe("neod row", () => {
	const state = (over: Partial<NeoUpdateState> = {}): NeoUpdateState =>
		({
			runningVersion: "0.9.2",
			runningMigrations: 38,
			releases: [],
			rollback: null,
			pending: null,
			upload: null,
			active: null,
			last: null,
			available: true,
			...over,
		}) as NeoUpdateState;

	test("last, named by its version", async () => {
		const out = await rows(
			deps({ machines: () => [], neo: { state: async () => state() } }),
		);
		expect(out.at(-1)).toMatchObject({
			kind: "neo",
			ref: "neo",
			name: "0.9.2",
			state: "ok",
			exposure: null,
		});
	});

	test("an uploaded release that waits is an update", async () => {
		const out = await rows(
			deps({
				machines: () => [],
				neo: {
					state: async () =>
						state({
							pending: { version: "0.9.3" } as NeoUpdateState["pending"],
						}),
				},
			}),
		);
		expect(out.at(-1)).toMatchObject({ state: "updates" });
		expect(out.at(-1)?.summary).toMatch(/0\.9\.3/);
	});

	test("a host that cannot update neod is not covered", async () => {
		const out = await rows(
			deps({
				machines: () => [],
				neo: { state: async () => state({ available: false }) },
			}),
		);
		expect(out.at(-1)?.state).toBe("not-covered");
	});

	test("a state that throws is a failed row", async () => {
		const out = await rows(
			deps({
				machines: () => [],
				neo: {
					state: async () => {
						throw new Error("boom");
					},
				},
			}),
		);
		expect(out.at(-1)).toMatchObject({ state: "failed", reason: "boom" });
	});
});

describe("exposure facts that cannot be read", () => {
	test("rows show no tier rather than a wrong 'internal'", async () => {
		const seen: string[] = [];
		const out = await rows(
			deps({
				exposureFacts: async () => {
					throw new Error("db busy");
				},
				onError: (what) => void seen.push(what),
			}),
		);
		expect(out.every((r) => r.exposure === null)).toBe(true);
		expect(seen).toContain("overview exposure");
	});
});

describe("updatesSummary", () => {
	test("singular and plural", () => {
		expect(updatesSummary([pkg("a")])).toBe("1 update");
		expect(updatesSummary([pkg("a"), pkg("b", true)])).toBe(
			"2 updates (1 security)",
		);
	});
});
