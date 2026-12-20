import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ok, run, sh, skipRealHost } from "./helpers.js";
import { installNeo, type NeoHost, removeNeoHost } from "./neo-host.js";
import { rootVirsh } from "./vm-host.js";

// 2b.1 on a real host: a stopped scratch machine's disk is exported through the running neo.service (a transient
// systemd unit runs qemu-img on a staging copy), the file is a real vmdk, and the download endpoint hands it to a
// signed-in browser only. Not verified here: a NAS destination on a real mount, an export of a large disk.

const remote = `/var/tmp/neo-disk-export-${process.pid}`;
const FEATURES = ["home", "machines", "machines.export", "settings"];
const NAME = "export-scratch";
const EXPORTS = "/var/lib/neo/exports";

describe.skipIf(skipRealHost)("disk export on the dev target", () => {
	let host: NeoHost;
	let file = "";

	const download = (name: string, withCookie: boolean) =>
		run([
			"curl",
			"-sS",
			"-o",
			"/var/tmp/neo-export-download",
			"-w",
			"%{http_code}",
			...(withCookie ? ["-H", `cookie: ${host.api.cookie}`] : []),
			`http://127.0.0.1:8080/download/export/${name}`,
		]).out.trim();

	beforeAll(async () => {
		host = await installNeo(remote, FEATURES);
		const created = host.api.do("machines.create", {
			opId: host.api.opId(),
			name: NAME,
			preset: "linux",
			source: { kind: "blank" },
			vcpus: 1,
			memoryMiB: 512,
			diskGiB: 1,
			diskBus: "virtio",
			network: { kind: "nat" },
			startAfter: false,
		});
		const job = await host.api.job(String(created.jobId), 120_000);
		if (job.state !== "succeeded")
			throw new Error(`create failed: ${job.message}`);
	}, 60 * 60_000);

	afterAll(() => {
		run(["rm", "-f", "/var/tmp/neo-export-download"]);
		if (host) {
			host.api.mutate("machines.delete", {
				name: NAME,
				deleteDisks: true,
				opId: host.api.opId(),
			});
			removeNeoHost(host);
		}
		rootVirsh(["undefine", "--domain", NAME, "--nvram"]);
		run(["rm", "-rf", EXPORTS, "/var/lib/neo/staging"]);
	}, 600_000);

	it(
		"exports the disk as a vmdk: the job succeeds, qemu-img says vmdk, the staging copy is gone, the machine is free",
		async () => {
			const started = host.api.do("machines.export", {
				name: NAME,
				target: "vda",
				format: "vmdk",
				destination: "exports",
				opId: host.api.opId(),
			});
			const job = await host.api.job(String(started.jobId), 180_000);
			expect(job.state, job.message).toBe("succeeded");
			file = String(job.result?.file);
			expect(file).toMatch(/^export-scratch-vda-\d{8}-\d{4}\.vmdk$/);
			const info = ok([
				"qemu-img",
				"info",
				"--output=json",
				`${EXPORTS}/${file}`,
			]);
			expect(JSON.parse(info).format).toBe("vmdk");
			const mode = sh(`stat -c %a ${EXPORTS}/${file}`).trim();
			expect(mode).toBe("600");
			expect(sh("ls /var/lib/neo/staging 2>/dev/null || true").trim()).toBe("");
			const machines =
				host.api.query<{ name: string; busy: unknown }[]>("machines.list");
			expect(machines.find((m) => m.name === NAME)?.busy ?? null).toBeNull();
		},
		5 * 60_000,
	);

	it("lists the export, and a second one next to it does not replace the first", async () => {
		const listed = host.api.query<{ file: string }[]>("machines.exports.list");
		expect(listed.map((e) => e.file)).toContain(file);
		const again = host.api.do("machines.export", {
			name: NAME,
			target: "vda",
			format: "qcow2-compressed",
			destination: "exports",
			opId: host.api.opId(),
		});
		const job = await host.api.job(String(again.jobId), 180_000);
		expect(job.state, job.message).toBe("succeeded");
		expect(String(job.result?.file)).toMatch(/\.qcow2$/);
		expect(sh(`ls ${EXPORTS}`).split("\n")).toContain(file);
	});

	it("a signed-in browser downloads the file as an attachment; the bytes are the file", () => {
		expect(download(file, true)).toBe("200");
		expect(sh(`cmp /var/tmp/neo-export-download ${EXPORTS}/${file}`)).toBe("");
	});

	it("the download needs a session, and a hostile name gets nothing", () => {
		expect(download(file, false)).toBe("401");
		for (const hostile of [
			"..%2f..%2fetc%2fpasswd",
			"%2e%2e%2fshadow",
			".hidden",
			"nope.vmdk",
		])
			expect(
				["400", "404"],
				`${hostile}: ${download(hostile, true)}`,
			).toContain(download(hostile, true));
	});

	it("a hostile name is refused by delete too, and a real one is removed", () => {
		expect(
			host.api.mutate("machines.exports.delete", { file: "../x" }).error?.data
				?.code,
		).toBe("BAD_REQUEST");
		const gone = host.api.mutate("machines.exports.delete", { file });
		expect(gone.error).toBeUndefined();
		expect(sh(`ls ${EXPORTS}`).split("\n")).not.toContain(file);
	});
	// A running machine is exported too since 2c.6: see export-running.test.ts.
});
