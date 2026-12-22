import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { container, root, run, sh, skipRealHost } from "./helpers.js";
import { installNeo, type NeoHost, removeNeoHost } from "./neo-host.js";
import {
	addressOf,
	copyNodeToSecond,
	runSecond,
	SECOND_NAME,
	startSecond,
	stopSecond,
} from "./second-target.js";
import { waitFor } from "./vm-api.js";
import { rootVirsh } from "./vm-host.js";

// 2b.2 on a real host: the URL download through the running neo.service. A tiny file server
// (static-server.mjs, the release's Node) runs in the main container (reachable on 127.0.0.1 and on its own address:
// both must be refused) and in the second container (an address on the Docker LAN: allowed only with allowLan).
// The NAS folder case of this file moved to nas-iso.test.ts in 2c.8: the folder is on a mounted NFS share now.
// Not verified here: a public host over TLS.

const remote = `/var/tmp/neo-iso-download-${process.pid}`;
const NODE = "/opt/neo/node/bin/node";
const PORT = "8099";
const SHA = createHash("sha256")
	.update(Buffer.alloc(1_048_576, 0x37))
	.digest("hex");
const FEATURES = ["home", "machines", "machines.iso-url", "settings"];

describe.skipIf(skipRealHost)(
	"image download and NAS on the dev target",
	() => {
		let host: NeoHost;
		let lanUrl = "";
		let ownUrl = "";

		const download = (
			url: string,
			name: string,
			over: Record<string, unknown> = {},
		) =>
			host.api.mutate("iso.download", { url, name, allowLan: false, ...over });
		const codeOf = (a: { error?: { data?: { neoCode?: string } } }) =>
			a.error?.data?.neoCode;
		const volumes = () => rootVirsh(["vol-list", "--pool", "neo-iso"]).out;
		const staged = () =>
			sh("ls /var/lib/neo/uploads 2>/dev/null | grep '^dl-' || true").trim();

		beforeAll(async () => {
			host = await installNeo(remote, FEATURES);
			execFileSync("docker", [
				"cp",
				`${root}/tests/integration-real/static-server.mjs`,
				`${container}:${remote}/static-server.mjs`,
			]);
			run([
				"bash",
				"-c",
				`nohup ${NODE} ${remote}/static-server.mjs ${PORT} >/dev/null 2>&1 </dev/null &`,
			]);
			startSecond();
			copyNodeToSecond();
			execFileSync("docker", [
				"cp",
				`${root}/tests/integration-real/static-server.mjs`,
				`${SECOND_NAME}:/var/tmp/static-server.mjs`,
			]);
			runSecond([
				"bash",
				"-c",
				`nohup /usr/local/bin/node /var/tmp/static-server.mjs ${PORT} >/dev/null 2>&1 </dev/null &`,
			]);
			lanUrl = `http://${addressOf(SECOND_NAME)}:${PORT}`;
			ownUrl = `http://${addressOf(container)}:${PORT}`;
			await waitFor(
				"the file servers",
				() =>
					run([
						"curl",
						"-fsS",
						"-o",
						"/dev/null",
						`http://127.0.0.1:${PORT}/test.iso`,
					]).status === 0 &&
					run(["curl", "-fsS", "-o", "/dev/null", `${lanUrl}/test.iso`])
						.status === 0,
				60_000,
			);
		}, 60 * 60_000);

		afterAll(() => {
			run(["pkill", "-f", "static-server.mjs"]);
			rootVirsh(["vol-delete", "--pool", "neo-iso", "--vol", "lan-test.iso"]);
			if (host) removeNeoHost(host);
			stopSecond();
		}, 600_000);

		it("the file servers are really there: the library starts without the test image", () => {
			expect(volumes()).not.toContain("lan-test.iso");
		});

		it("loopback and the host's own address are refused, also with allowLan; nothing is started", async () => {
			for (const base of [
				`http://127.0.0.1:${PORT}`,
				`http://localhost:${PORT}`,
				ownUrl,
				`http://[::1]:${PORT}`,
			]) {
				for (const allowLan of [false, true]) {
					const answer = download(`${base}/test.iso`, "own.iso", { allowLan });
					expect(codeOf(answer), `${base} allowLan=${allowLan}`).toBe(
						"INVALID",
					);
				}
			}
			// Only download jobs: the app store starts its own catalog.refresh job after an install.
			const jobs = host.api.query<unknown[]>("jobs.list", {
				kind: "iso.download",
			});
			expect(jobs, JSON.stringify(jobs)).toHaveLength(0);
			expect(volumes()).not.toContain("own.iso");
		});

		it("the cloud metadata address is refused with allowLan too", () => {
			expect(
				codeOf(
					download("http://169.254.169.254/latest/meta-data/", "meta.iso", {
						allowLan: true,
					}),
				),
			).toBe("INVALID");
		});

		it(
			"an address on the LAN is refused by default and downloaded with allowLan; the checksum is checked while it streams",
			async () => {
				expect(codeOf(download(`${lanUrl}/test.iso`, "lan-test.iso"))).toBe(
					"INVALID",
				);
				const answer = download(`${lanUrl}/test.iso`, "lan-test.iso", {
					allowLan: true,
					sha256: SHA,
				});
				expect(answer.error, JSON.stringify(answer.error)).toBeUndefined();
				const job = await host.api.job(
					String(answer.result?.data.jobId),
					120_000,
				);
				expect(job.state, job.message).toBe("succeeded");
				expect(job.result).toMatchObject({
					name: "lan-test.iso",
					sizeBytes: 1_048_576,
					sha256: SHA,
				});
				const listed = host.api
					.query<{ name: string; pool: string; sizeBytes: number }[]>(
						"iso.list",
					)
					.find((i) => i.name === "lan-test.iso");
				expect(listed).toMatchObject({ pool: "neo-iso", sizeBytes: 1_048_576 });
				expect(volumes()).toContain("lan-test.iso");
				// the volume holds the bytes that were served
				expect(
					sh("sha256sum /var/lib/libvirt/images/neo-iso/lan-test.iso").split(
						" ",
					)[0],
				).toBe(SHA);
				expect(staged()).toBe("");
				// the name is taken now
				expect(
					codeOf(
						download(`${lanUrl}/test.iso`, "lan-test.iso", { allowLan: true }),
					),
				).toBe("CONFLICT");
			},
			5 * 60_000,
		);

		it(
			"a wrong checksum fails the job, leaves no image and no staging file",
			async () => {
				const answer = download(`${lanUrl}/test.iso`, "wrong-sum.iso", {
					allowLan: true,
					sha256: "0".repeat(64),
				});
				const job = await host.api.job(
					String(answer.result?.data.jobId),
					120_000,
				);
				expect(job.state).toBe("failed");
				expect(job.message).toContain(
					`Checksum mismatch: expected ${"0".repeat(64)}, got ${SHA}`,
				);
				expect(volumes()).not.toContain("wrong-sum.iso");
				expect(staged()).toBe("");
			},
			3 * 60_000,
		);

		it(
			"a redirect to the metadata address or to loopback is refused when the job follows it",
			async () => {
				for (const [path, name] of [
					["redirect-metadata", "r-meta.iso"],
					["redirect-loopback", "r-loop.iso"],
				] as const) {
					const answer = download(`${lanUrl}/${path}`, name, {
						allowLan: true,
					});
					expect(answer.error, JSON.stringify(answer.error)).toBeUndefined();
					const job = await host.api.job(
						String(answer.result?.data.jobId),
						120_000,
					);
					expect(job.state).toBe("failed");
					expect(job.message).toMatch(/not allowed/);
					expect(volumes()).not.toContain(name);
				}
				expect(staged()).toBe("");
			},
			5 * 60_000,
		);

		it(
			"a redirect on the LAN is followed",
			async () => {
				const answer = download(`${lanUrl}/redirect-test`, "redirected.iso", {
					allowLan: true,
				});
				const job = await host.api.job(
					String(answer.result?.data.jobId),
					120_000,
				);
				expect(job.state, job.message).toBe("succeeded");
				rootVirsh([
					"vol-delete",
					"--pool",
					"neo-iso",
					"--vol",
					"redirected.iso",
				]);
			},
			3 * 60_000,
		);

		it(
			"a cancelled download leaves nothing behind",
			async () => {
				const answer = download(`${lanUrl}/slow.iso`, "slow.iso", {
					allowLan: true,
				});
				const jobId = String(answer.result?.data.jobId);
				// Wait for what the cancel is about: the job is running and has opened its staging file. A job that is final
				// already is a defect of the job runner (the unit goes on), so say what the row shows.
				let row = "";
				try {
					await waitFor(
						"the download to run",
						() => {
							const view = host.api.query<{ state: string }>("jobs.get", {
								id: jobId,
							});
							row = JSON.stringify(view);
							if (
								["failed", "interrupted", "cancelled", "succeeded"].includes(
									view.state,
								)
							)
								throw new Error(`the download job ended by itself`);
							return view.state === "running" && staged() !== "";
						},
						30_000,
						250,
					);
				} catch (error) {
					const unit = sh(
						`systemctl status neo-job-${jobId} --no-pager 2>&1 | head -8 || true`,
					);
					throw new Error(
						`${(error as Error).message}; job row: ${row}; staged: ${staged()}; unit: ${unit}`,
					);
				}
				host.api.do("jobs.cancel", { id: jobId });
				const job = await host.api.job(jobId, 60_000);
				expect(job.state).toBe("cancelled");
				await waitFor(
					"the staging file to be gone",
					() => staged() === "",
					30_000,
				);
				expect(volumes()).not.toContain("slow.iso");
			},
			3 * 60_000,
		);
	},
);
