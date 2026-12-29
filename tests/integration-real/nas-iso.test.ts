import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { run, sh, skipRealHost } from "./helpers.js";
import { installNeo, type NeoHost, removeNeoHost } from "./neo-host.js";
import {
	freezeNfsServer,
	NFS_EXPORT,
	nfsSkipReason,
	onServer,
	startNfsServer,
	thawNfsServer,
} from "./nfs-server.js";
import { waitFor } from "./vm-api.js";
import {
	contractName,
	realFixture,
	removeContractLeftovers,
	rootVirsh,
} from "./vm-host.js";

// NAS ISO folders on a mounted NFS share (2c.8), through the running neo.service: the share is added over the API (the
// helper writes the units, 4.2a/4.2b), the ISO folder and its subfolders become libvirt pools, one image is attached to a
// scratch machine's CD drive, and a symlink on the share and a share that stops answering are handled. The server is a
// second dev-target container (nfs-server.ts); the cases skip with the recorded reason when the Docker kernel has no NFS.
// Not verified here (NUC only): the real NAS export and its squashing, libvirt-qemu reading an ISO from the share
// under AppArmor (the machine is not started), a mount that systemd makes on a real host's shared root.
const remote = `/var/tmp/neo-nas-iso-${process.pid}`;
const FEATURES = [
	"home",
	"machines",
	"machines.iso-nas",
	"settings",
	"settings.storage",
];
const ISOS = `${NFS_EXPORT}/isos`;

const skipNfs = skipRealHost ? "not a real-host run" : nfsSkipReason();
if (skipNfs && !skipRealHost)
	console.warn(`nas-iso: cases skipped: ${skipNfs}`);

interface Image {
	name: string;
	pool: string;
	folder: string | null;
	unavailable?: boolean;
}
interface Mount {
	spec: { name: string };
	status: { state: string };
}

const poolNames = () =>
	rootVirsh(["pool-list", "--all", "--name"])
		.out.split("\n")
		.map((l) => l.trim())
		.filter((n) => n.startsWith("neo-nas"));

const cleanShare = () =>
	sh(
		"systemctl disable --now mnt-neo-nas.automount mnt-neo-nas.mount 2>/dev/null || true; umount -l /mnt/neo/nas 2>/dev/null || true; rm -f /etc/systemd/system/mnt-neo-nas.mount /etc/systemd/system/mnt-neo-nas.automount; rmdir /mnt/neo/nas 2>/dev/null || true; systemctl daemon-reload; true",
	);

describe.skipIf(skipRealHost || skipNfs !== null)(
	"nas iso folders on a mounted share",
	{ timeout: 5 * 60_000 },
	() => {
		let host: NeoHost;
		let server = "";
		let scratch = "";

		const images = () => host.api.query<Image[]>("iso.list");
		const nasImages = () => images().filter((i) => i.pool !== "neo-iso");
		const mounts = () => host.api.query<Mount[]>("storage.mounts.list");
		const codeOf = (a: { error?: { data?: { neoCode?: string } } }) =>
			a.error?.data?.neoCode;
		const setFolder = (
			folder: string,
			includeSubfolders: boolean,
			mount: string | null = "nas",
		) => host.api.mutate("iso.nas.set", { mount, folder, includeSubfolders });

		beforeAll(async () => {
			server = startNfsServer().address;
			// The folders the cases read: images in the folder and in two subfolders, a hidden folder that must be skipped.
			onServer([
				"bash",
				"-c",
				[
					`rm -rf ${ISOS}`,
					`mkdir -p ${ISOS}/linux ${ISOS}/tools ${ISOS}/.hidden`,
					`dd if=/dev/zero of=${ISOS}/top.iso bs=1024 count=64 2>/dev/null`,
					`dd if=/dev/zero of=${ISOS}/linux/debian.iso bs=1024 count=96 2>/dev/null`,
					`dd if=/dev/zero of=${ISOS}/tools/memtest.iso bs=1024 count=32 2>/dev/null`,
					`dd if=/dev/zero of=${ISOS}/.hidden/secret.iso bs=1024 count=8 2>/dev/null`,
					`chmod -R a+rX ${ISOS}`,
				].join(" && "),
			]);
			// A real host's root mount is shared, which is how a mount systemd makes later shows up in the helper's sandbox.
			sh("mount --make-rshared /");
			host = await installNeo(remote, FEATURES);
			const fixture = await realFixture();
			scratch = contractName("nasiso");
			await fixture.scratch(scratch);
		}, 40 * 60_000);

		afterAll(() => {
			thawNfsServer();
			removeContractLeftovers();
			for (const pool of poolNames()) {
				rootVirsh(["pool-destroy", "--pool", pool]);
				rootVirsh(["pool-undefine", "--pool", pool]);
			}
			if (host) removeNeoHost(host);
			cleanShare();
		}, 10 * 60_000);

		it("the share is added over the API and mounts", () => {
			host.api.do(
				"storage.mounts.add",
				{
					spec: {
						name: "nas",
						server,
						export: NFS_EXPORT,
						version: "3",
						readOnly: false,
					},
					purposes: ["iso"],
				},
				180,
			);
			expect(mounts().map((m) => [m.spec.name, m.status.state])).toEqual([
				["nas", "mounted"],
			]);
		});

		it("refuses folders that are not plain folders of the share, and sets nothing", () => {
			for (const folder of ["missing", "../x", "/etc", "isos/../../x"]) {
				expect(setFolder(folder, false).error, folder).toBeDefined();
			}
			expect(setFolder("isos", false, "ghost").error).toBeDefined();
			expect(host.api.query("iso.nas.get")).toEqual({
				mount: null,
				folder: "",
				includeSubfolders: false,
			});
			expect(poolNames()).toEqual([]);
		});

		it("the folder and two subfolders are listed; a hidden folder is not; each is a running, autostarted libvirt pool", () => {
			host.api.do("iso.nas.set", {
				mount: "nas",
				folder: "isos",
				includeSubfolders: true,
			});
			const found = nasImages();
			const byName = Object.fromEntries(found.map((i) => [i.name, i]));
			expect(Object.keys(byName).sort()).toEqual([
				"debian.iso",
				"memtest.iso",
				"top.iso",
			]);
			expect(byName["top.iso"]).toMatchObject({
				pool: "neo-nas",
				folder: null,
			});
			expect(byName["debian.iso"]?.folder).toBe("linux");
			expect(byName["memtest.iso"]?.folder).toBe("tools");
			expect(byName["debian.iso"]?.pool).toMatch(/^neo-nas-[0-9a-f]{8}$/);
			expect(found.some((i) => i.name === "secret.iso")).toBe(false);
			const pools = poolNames();
			expect(pools).toHaveLength(3);
			for (const pool of pools) {
				const info = rootVirsh(["pool-info", "--pool", pool]).out;
				expect(info, pool).toMatch(/State:\s+running/);
				expect(info, pool).toMatch(/Autostart:\s+yes/);
			}
			expect(rootVirsh(["pool-dumpxml", "--pool", "neo-nas"]).out).toContain(
				"<path>/mnt/neo/nas/isos</path>",
			);
			// libvirt sees the files where they are
			expect(
				rootVirsh(["vol-list", "--pool", byName["debian.iso"]?.pool ?? ""]).out,
			).toContain("debian.iso");
		});

		it("an image of a subfolder attaches to a scratch machine's CD drive, and the share cannot be let go meanwhile", () => {
			const debian = nasImages().find((i) => i.name === "debian.iso");
			expect(debian).toBeDefined();
			const image = { pool: debian?.pool, volume: "debian.iso" };
			host.api.do("machines.cdrom.set", {
				name: scratch,
				image,
				opId: host.api.opId(),
			});
			const cd = host.api.query<{
				cdroms: { image: { pool: string; volume: string } | null }[];
			}>("machines.get", { name: scratch }).cdroms;
			expect(cd.some((c) => c.image?.volume === "debian.iso")).toBe(true);
			const xml = rootVirsh(["dumpxml", "--domain", scratch, "--inactive"]).out;
			expect(xml).toContain(
				`<source pool='${debian?.pool}' volume='debian.iso'`,
			);
			// not relabelled: the share's files keep their owner
			expect(xml).toContain("relabel='no'");
			expect(
				codeOf(host.api.mutate("storage.mounts.unmount", { name: "nas" })),
			).toBe("CONFLICT");
			expect(
				codeOf(host.api.mutate("storage.mounts.remove", { name: "nas" })),
			).toBe("CONFLICT");
			expect(
				codeOf(
					host.api.mutate("iso.nas.set", {
						mount: null,
						folder: "",
						includeSubfolders: false,
					}),
				),
			).toBe("CONFLICT");
			expect(
				codeOf(setFolder("isos", false)),
				"dropping the subfolder pools would drop the image's pool",
			).toBe("CONFLICT");
			host.api.do("machines.cdrom.set", {
				name: scratch,
				image: null,
				opId: host.api.opId(),
			});
		});

		it("a symlink on the share is neither a pool nor a folder to choose", () => {
			onServer(["ln", "-sfn", "/etc", `${ISOS}/escape`]);
			host.api.do("iso.nas.refresh", {});
			expect(poolNames()).toHaveLength(3);
			for (const pool of poolNames())
				expect(
					rootVirsh(["pool-dumpxml", "--pool", pool]).out,
					pool,
				).not.toContain("<path>/etc");
			expect(nasImages().some((i) => i.name === "passwd")).toBe(false);
			expect(codeOf(setFolder("isos/escape", false))).toBeDefined();
			expect(() =>
				host.api.query("iso.nas.browse", { name: "nas", rel: "isos/escape" }),
			).toThrow();
			const listing = host.api.query<{ name: string }[]>("iso.nas.browse", {
				name: "nas",
				rel: "isos",
			});
			expect(listing.map((e) => e.name)).not.toContain("escape");
			expect(listing.map((e) => e.name)).not.toContain(".hidden");
			onServer(["rm", "-f", `${ISOS}/escape`]);
		});

		it(
			"an image that is a link on the share is never read: not for a machine, not as a disc, not below a folder that became a link",
			async () => {
				// what a link must not lead to: a file only root may read, and a folder of such files, on neod's own computer
				const PRIVATE = "/root/neo-ct-private";
				const MARK = "neo-ct-private-mark";
				sh(
					`install -d -m 0700 ${PRIVATE} && truncate -s 1M ${PRIVATE}/x.img && printf ${MARK} | dd of=${PRIVATE}/x.img conv=notrunc status=none && cp ${PRIVATE}/x.img ${PRIVATE}/swap.img && chmod 0600 ${PRIVATE}/*`,
				);
				onServer([
					"bash",
					"-c",
					`mkdir -p ${ISOS}/links && truncate -s 1M ${ISOS}/links/plain.img ${ISOS}/links/swap.img && chmod -R a+rX ${ISOS}/links && ln -s ${PRIVATE}/x.img ${ISOS}/links/x.img`,
				]);
				const poolOf = (name: string) =>
					nasImages().find((i) => i.name === name)?.pool;
				const create = async (name: string, pool: string, volume: string) => {
					const answer = host.api.mutate("machines.create", {
						opId: host.api.opId(),
						name,
						preset: "linux",
						source: { kind: "import", image: { pool, volume } },
						vcpus: 1,
						memoryMiB: 256,
						diskGiB: 1,
						diskBus: "virtio",
						network: { kind: "nat" },
						startAfter: false,
					});
					// refused before there is a job: as good
					if (answer.error)
						return { state: "failed", message: JSON.stringify(answer.error) };
					const jobId = String(answer.result?.data.jobId);
					return waitFor(
						`the job for ${name} to end`,
						() => {
							const job = host.api.query<{ state: string; message: string }>(
								"jobs.get",
								{ id: jobId },
							);
							return job.state === "queued" || job.state === "running"
								? null
								: job;
						},
						180_000,
						1000,
					);
				};
				const attach = (pool: string, volume: string) =>
					host.api.mutate("machines.cdrom.set", {
						name: scratch,
						image: { pool, volume },
						opId: host.api.opId(),
					});
				const disks = () => rootVirsh(["vol-list", "--pool", "neo-vms"]).out;
				try {
					host.api.do("iso.nas.refresh", {});
					const pool = poolOf("plain.img") as string;
					expect(pool).toMatch(/^neo-nas-/);

					// an ordinary file is still used, read by neod itself
					const plain = contractName("nasplain");
					expect(await create(plain, pool, "plain.img")).toMatchObject({
						state: "succeeded",
					});

					const linked = contractName("naslinked");
					const job = await create(linked, pool, "x.img");
					expect(job.state).toBe("failed");
					expect(job.message).toContain("x.img is a link");
					expect(disks()).not.toContain(linked);
					expect(
						run(["grep", "-rlsa", MARK, "/var/lib/neo/staging"]).out.trim(),
					).toBe("");
					expect(codeOf(attach(pool, "x.img"))).toBe("INVALID");

					// the folder itself becomes a link while its pool runs
					onServer([
						"bash",
						"-c",
						`mv ${ISOS}/links ${ISOS}/.links && ln -s ${PRIVATE} ${ISOS}/links`,
					]);
					const swapped = contractName("nasswapped");
					// the share's attributes are cached for some seconds
					await waitFor(
						"the link to be seen here",
						() => run(["test", "-L", "/mnt/neo/nas/isos/links"]).status === 0,
						120_000,
						1000,
					);
					const after = await create(swapped, pool, "swap.img");
					expect(after.state).toBe("failed");
					expect(disks()).not.toContain(swapped);
					expect(attach(pool, "swap.img").error).toBeDefined();
					expect(
						rootVirsh(["dumpxml", "--domain", scratch, "--inactive"]).out,
					).not.toContain("swap.img");
				} finally {
					onServer(["rm", "-rf", `${ISOS}/links`, `${ISOS}/.links`]);
					sh(`rm -rf ${PRIVATE}`);
					host.api.do("iso.nas.refresh", {});
				}
			},
			10 * 60_000,
		);

		it("an explicit refresh follows the share: a new subfolder gets its pool, a removed one loses it, files stay", () => {
			onServer([
				"bash",
				"-c",
				`mkdir -p ${ISOS}/new && dd if=/dev/zero of=${ISOS}/new/fresh.iso bs=1024 count=16 2>/dev/null && chmod -R a+rX ${ISOS}/new && rm -rf ${ISOS}/tools`,
			]);
			host.api.do("iso.nas.refresh", {});
			const names = nasImages().map((i) => i.name);
			expect(names).toContain("fresh.iso");
			expect(names).not.toContain("memtest.iso");
			expect(poolNames()).toHaveLength(3);
			expect(onServer(["ls", `${ISOS}/linux`]).stdout).toContain("debian.iso");
		});

		it("turning subfolders off removes their pools only; the files stay on the share", () => {
			host.api.do("iso.nas.set", {
				mount: "nas",
				folder: "isos",
				includeSubfolders: false,
			});
			expect(poolNames()).toEqual(["neo-nas"]);
			expect(nasImages().map((i) => i.name)).toEqual(["top.iso"]);
			expect(onServer(["ls", `${ISOS}/linux`]).stdout).toContain("debian.iso");
		});

		it(
			"a share that stops answering: the library still answers, its images are unavailable, and nothing new attaches",
			async () => {
				host.api.do("iso.nas.set", {
					mount: "nas",
					folder: "isos",
					includeSubfolders: true,
				});
				expect(nasImages().length).toBeGreaterThan(0);
				freezeNfsServer();
				await waitFor(
					"the share to be seen as stalled",
					() => mounts()[0]?.status.state === "stalled",
					120_000,
					2000,
				);
				const started = Date.now();
				const during = nasImages();
				expect(Date.now() - started).toBeLessThan(15_000);
				expect(during.length).toBeGreaterThan(0);
				expect(during.every((i) => i.unavailable === true)).toBe(true);
				const top = during.find((i) => i.name === "top.iso");
				const attach = host.api.mutate("machines.cdrom.set", {
					name: scratch,
					image: { pool: top?.pool, volume: "top.iso" },
					opId: host.api.opId(),
				});
				expect(codeOf(attach)).toBe("UNAVAILABLE");
				expect(codeOf(setFolder("isos/linux", false))).toBe("UNAVAILABLE");
				thawNfsServer();
				await waitFor(
					"the share to answer again",
					() => mounts()[0]?.status.state === "mounted",
					120_000,
					2000,
				);
				await waitFor(
					"the images to be available again",
					() => nasImages().every((i) => !i.unavailable),
					60_000,
					2000,
				);
			},
			10 * 60_000,
		);

		it(
			"the folder is let go; the share can then be unmounted and removed",
			() => {
				host.api.do("iso.nas.set", {
					mount: null,
					folder: "",
					includeSubfolders: false,
				});
				expect(poolNames()).toEqual([]);
				expect(onServer(["ls", ISOS]).stdout).toContain("top.iso");
				host.api.do("storage.mounts.unmount", { name: "nas" }, 180);
				host.api.do("storage.mounts.remove", { name: "nas" }, 180);
				expect(mounts()).toEqual([]);
				expect(
					run(["test", "-e", "/etc/systemd/system/mnt-neo-nas.mount"]).status,
				).not.toBe(0);
			},
			5 * 60_000,
		);
	},
);
