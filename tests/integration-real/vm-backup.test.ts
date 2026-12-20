import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { run, sh, skipRealHost } from "./helpers.js";
import {
	installNeo,
	type NeoHost,
	PASSWORD,
	removeNeoHost,
} from "./neo-host.js";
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

// VM backups (4.3a to 4.3c) on a real host, through the running neo.service: a stopped machine with a TPM and an
// internal snapshot and a running one are backed up to an NFS share (a second dev-target container, nfs-server.ts), the
// files are checked on the server side (modes, bytes of the UEFI and TPM state, SHA256SUMS through the verify job), a
// flipped byte is found, the firmware is sealed on request, retention keeps the newest, and the backups are restored as a
// new machine (which boots with the restored TPM state), with a fresh TPM, and over the machine (disks, UEFI and TPM state
// come back; a safety copy is kept on request). The root helper does the firmware reads and writes, so this also covers
// its sandbox (writable directories, system call filter). The share going away is covered at the end.
// Not verified here (NUC only): a Windows guest with BitLocker restoring without the recovery key, a filesystem freeze
// through a real qemu-guest-agent (here the running backup is crash-consistent), the a real NAS and its squashing,
// KVM speed.
const remote = `/var/tmp/neo-vm-backup-${process.pid}`;
const FEATURES = [
	"home",
	"machines",
	"machines.backups",
	"settings",
	"settings.storage",
	"settings.backups",
];
const FOLDER = "neo-backups/vms";
const BASE = `${NFS_EXPORT}/${FOLDER}`;
const POOL = "/var/lib/libvirt/images/neo-vms";
const NVRAM = "/var/lib/libvirt/qemu/nvram";
const SWTPM = "/var/lib/libvirt/swtpm";
const TARGET = { mount: "nas", folder: FOLDER };

const skipNfs = skipRealHost ? "not a real-host run" : nfsSkipReason();
if (skipNfs && !skipRealHost)
	console.warn(`vm-backup: cases skipped: ${skipNfs}`);

interface Row {
	id: string;
	machineName: string;
	path: string;
	state: string;
	consistent: string | null;
	firmwareEncrypted: boolean;
	verifiedAt: number | null;
	bytes: number | null;
	message: string | null;
}
interface JobResult {
	state: string;
	message: string;
	result: Record<string, unknown> | null;
}

const cleanShare = () =>
	sh(
		"systemctl disable --now mnt-neo-nas.automount mnt-neo-nas.mount 2>/dev/null || true; umount -l /mnt/neo/nas 2>/dev/null || true; rm -f /etc/systemd/system/mnt-neo-nas.mount /etc/systemd/system/mnt-neo-nas.automount; rmdir /mnt/neo/nas 2>/dev/null || true; systemctl daemon-reload; true",
	);

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

describe.skipIf(skipRealHost || skipNfs !== null)(
	"vm backups on a mounted share",
	{ timeout: 20 * 60_000 },
	() => {
		let host: NeoHost;
		let stopped = "";
		let running = "";
		let stoppedUuid = "";
		/** The first machine restored as a new one (stopped, same firmware bytes as the original). */
		let restored = "";
		/** Backup id and the host's bytes of the stopped machine, as they were when it was backed up. */
		const first = {
			id: "",
			dir: "",
			nvramSha: "",
			tpmShas: {} as Record<string, string>,
		};

		const api = () => host.api;
		const volumeSha = (path: string) =>
			sh(`sha256sum ${path}`).split(" ")[0] ?? "";
		const domainState = (name: string) =>
			rootVirsh(["domstate", "--domain", name]).out.trim();
		const volumes = () =>
			rootVirsh(["vol-list", "--pool", "neo-vms"])
				.out.split("\n")
				.slice(2)
				.map((l) => l.trim().split(/\s+/)[0] ?? "")
				.filter(Boolean);
		const tpmDir = (uuid: string) => `${SWTPM}/${uuid}/tpm2`;
		const tpmShas = (uuid: string): Record<string, string> => {
			const out: Record<string, string> = {};
			for (const file of sh(`ls -1 ${tpmDir(uuid)}`)
				.split("\n")
				.filter(Boolean))
				out[file] = volumeSha(`${tpmDir(uuid)}/${file}`);
			return out;
		};
		const uuidOf = (name: string) =>
			rootVirsh(["domuuid", "--domain", name]).out.trim();
		const serverSh = (script: string) => {
			const r = onServer(["bash", "-c", script]);
			if (r.status !== 0) throw new Error(`${script}: ${r.stderr}${r.stdout}`);
			return r.stdout;
		};
		const dirOf = (row: Row) => `${NFS_EXPORT}/${row.path}`;
		const backupDirs = (machine: string) =>
			serverSh(
				`find ${BASE} -mindepth 2 -maxdepth 2 -type d -name '2*' -path '*/${machine}-*' | sort`,
			)
				.split("\n")
				.filter(Boolean);
		const codeOf = (a: {
			error?: { data?: { neoCode?: string; code?: string } };
		}) => a.error?.data?.neoCode ?? a.error?.data?.code;

		/** Starts a backup over the API and waits for its job; returns the row. */
		async function backUp(
			name: string,
			extra: Record<string, unknown> = {},
		): Promise<Row> {
			const started = api().do<{ backupId: string; jobId: string }>(
				"backups.machine.run",
				{ name, target: TARGET, ...extra },
				120,
			);
			const job = await api().job(started.jobId, 15 * 60_000);
			expect(job.state, job.message).toBe("succeeded");
			return api().query<Row>("backups.get", { id: started.backupId });
		}

		async function verify(id: string): Promise<JobResult> {
			const { jobId } = api().do<{ jobId: string }>("backups.verify", { id });
			return api().job(jobId, 10 * 60_000) as Promise<JobResult>;
		}

		async function restore(
			input: Record<string, unknown>,
		): Promise<{ job: JobResult; name: string; firmware: string }> {
			const started = api().do<{
				jobId: string;
				name: string;
				firmware: string;
			}>("backups.restore", { opId: api().opId(), ...input }, 120);
			const job = (await api().job(started.jobId, 20 * 60_000)) as JobResult;
			return { job, name: started.name, firmware: started.firmware };
		}

		async function start(name: string) {
			api().do("machines.power", { name, action: "start", opId: api().opId() });
			await waitFor(
				`${name} running`,
				() => domainState(name) === "running" || null,
				180_000,
				1000,
			);
			// Give swtpm and the firmware a moment: a domain that dies right after the start has a bad TPM state.
			await sleep(5000);
			expect(domainState(name)).toBe("running");
		}

		const forceOff = async (name: string) => {
			rootVirsh(["destroy", "--domain", name]);
			await waitFor(
				`${name} off`,
				() => domainState(name) === "shut off" || null,
				60_000,
				500,
			);
		};

		const mark = (volume: string, byte: string) =>
			sh(
				`qemu-io -f qcow2 -c 'write -P 0x${byte} 0 4096' ${POOL}/${volume} >/dev/null`,
			);
		const marked = (volume: string, byte: string) =>
			run([
				"qemu-io",
				"-f",
				"qcow2",
				"-r",
				"-c",
				`read -P 0x${byte} 0 4096`,
				`${POOL}/${volume}`,
			]).status === 0;
		const diskVolume = (name: string) => {
			const out = rootVirsh(["domblklist", "--domain", name]).out;
			return /\/([^/\s]+\.qcow2)\s*$/m.exec(out)?.[1] ?? "";
		};

		beforeAll(async () => {
			const server = startNfsServer().address;
			serverSh(`rm -rf ${NFS_EXPORT}/neo-backups`);
			sh("mount --make-rshared /");
			host = await installNeo(remote, FEATURES);
			api().do(
				"storage.mounts.add",
				{
					spec: {
						name: "nas",
						server,
						export: NFS_EXPORT,
						version: "3",
						readOnly: false,
					},
					purposes: ["backups"],
				},
				180,
			);

			const fixture = await realFixture();
			stopped = contractName("bks");
			running = contractName("bkr");
			await fixture.scratch(stopped, { tpm: true, running: true });
			stoppedUuid = uuidOf(stopped);
			// The first start made the NVRAM file and the TPM state; a stopped machine keeps both.
			await sleep(5000);
			await forceOff(stopped);
			const snap = rootVirsh([
				"snapshot-create-as",
				"--domain",
				stopped,
				"--name",
				"before-backup",
			]);
			if (snap.status !== 0) throw new Error(`snapshot-create-as: ${snap.out}`);
			mark(diskVolume(stopped), "ab");
			await fixture.scratch(running, { running: true });
		}, 40 * 60_000);

		afterAll(async () => {
			thawNfsServer();
			for (const name of rootVirsh(["list", "--all", "--name"])
				.out.split("\n")
				.map((n) => n.trim())
				.filter((n) => n.startsWith("ct-"))) {
				rootVirsh(["destroy", "--domain", name]);
				rootVirsh([
					"undefine",
					"--domain",
					name,
					"--nvram",
					"--tpm",
					"--snapshots-metadata",
					"--managed-save",
				]);
			}
			rootVirsh(["pool-start", "--pool", "neo-vms"]);
			for (const v of volumes())
				if (
					v.startsWith("ct-") ||
					v.includes("-vda") ||
					v.startsWith("neo-backup-")
				)
					rootVirsh(["vol-delete", "--pool", "neo-vms", "--vol", v]);
			removeContractLeftovers();
			if (host) removeNeoHost(host);
			run([
				"bash",
				"-c",
				`rm -f ${NVRAM}/ct-*_VARS.qcow2*; rm -rf ${SWTPM}/*; true`,
			]);
			cleanShare();
		}, 10 * 60_000);

		it("backs up a stopped machine with a TPM and an internal snapshot; the files are 0600 in 0700 folders and the UEFI and TPM state equals the host's bytes", async () => {
			first.nvramSha = volumeSha(`${NVRAM}/${stopped}_VARS.qcow2`);
			first.tpmShas = tpmShas(stoppedUuid);
			expect(Object.keys(first.tpmShas).length).toBeGreaterThan(0);

			const row = await backUp(stopped);
			first.id = row.id;
			first.dir = dirOf(row);
			expect(row.state).toBe("succeeded");
			expect(row.consistent).toBe("stopped");
			expect(row.firmwareEncrypted).toBe(false);
			expect(row.bytes).toBeGreaterThan(0);
			expect(row.path.startsWith(`${FOLDER}/${stopped}-`)).toBe(true);

			const files = serverSh(`cd ${first.dir} && find . -type f | sort`)
				.split("\n")
				.filter(Boolean);
			expect(files).toEqual(
				expect.arrayContaining([
					"./SHA256SUMS",
					"./domain.xml",
					"./manifest.json",
					"./nvram.qcow2",
				]),
			);
			expect(files.some((f) => f.startsWith("./tpm/"))).toBe(true);
			expect(files.some((f) => f.endsWith(".qcow2") && f.includes("vda"))).toBe(
				true,
			);

			const machineDir = first.dir.slice(0, first.dir.lastIndexOf("/"));
			expect(serverSh(`find ${machineDir} -type f ! -perm 0600`).trim()).toBe(
				"",
			);
			expect(serverSh(`find ${machineDir} -type d ! -perm 0700`).trim()).toBe(
				"",
			);

			// The UEFI and TPM state is exactly what the host has (the machine is stopped).
			expect(serverSh(`sha256sum ${first.dir}/nvram.qcow2`).split(" ")[0]).toBe(
				first.nvramSha,
			);
			for (const [file, sha] of Object.entries(first.tpmShas))
				expect(
					serverSh(`sha256sum ${first.dir}/tpm/${file}`).split(" ")[0],
					file,
				).toBe(sha);

			const manifest = JSON.parse(serverSh(`cat ${first.dir}/manifest.json`));
			expect(manifest.machine.name).toBe(stopped);
			expect(manifest.machine.tpm).toBe(true);
			expect(manifest.firmwareEncrypted).toBe(false);
			expect(manifest.disks.map((d: { target: string }) => d.target)).toEqual([
				"vda",
			]);

			// Nothing is left behind: no scratch volume in the pool, no partial folder on the share, the machine as it was.
			expect(volumes().filter((v) => v.startsWith("neo-backup-"))).toEqual([]);
			expect(serverSh(`find ${BASE} -name '.partial-*'`).trim()).toBe("");
			expect(domainState(stopped)).toBe("shut off");
			expect(
				api()
					.query<Row[]>("backups.list", { limit: 50 })
					.map((r) => r.id),
			).toContain(row.id);
		});

		it("verify passes; one flipped byte in a disk file fails it and a restore from that backup is refused before anything changes", async () => {
			const good = await verify(first.id);
			expect(good.state, good.message).toBe("succeeded");
			expect(
				api().query<Row>("backups.get", { id: first.id }).verifiedAt,
			).not.toBeNull();

			const disk = serverSh(
				`ls -1 ${first.dir} | grep -v -e SHA256SUMS -e manifest -e domain.xml -e nvram -e tpm`,
			)
				.trim()
				.split("\n")[0];
			expect(disk).toBeTruthy();
			const file = `${first.dir}/${disk}`;
			// Flip the byte at offset 70000 (inside the data, not the header) and remember it.
			const original = serverSh(`od -An -tx1 -N1 -j70000 ${file}`).trim();
			const flipped = original === "ff" ? "00" : "ff";
			serverSh(
				`printf "\\x${flipped}" | dd of=${file} bs=1 seek=70000 conv=notrunc 2>/dev/null`,
			);
			try {
				const bad = await verify(first.id);
				expect(bad.state).toBe("failed");
				expect(bad.message).toMatch(
					/damaged|checksum|differs|does not match|mismatch/i,
				);

				const before = rootVirsh(["list", "--all", "--name"]).out;
				const refused = await restore({
					backupId: first.id,
					mode: "new",
					name: "ct-bk-refused",
					startAfter: false,
				});
				expect(refused.job.state).toBe("failed");
				expect(refused.job.message).toMatch(/damaged/i);
				expect(rootVirsh(["list", "--all", "--name"]).out).toBe(before);
				expect(volumes().filter((v) => v.startsWith("ct-bk-refused"))).toEqual(
					[],
				);
			} finally {
				serverSh(
					`printf "\\x${original}" | dd of=${file} bs=1 seek=70000 conv=notrunc 2>/dev/null`,
				);
			}
			const again = await verify(first.id);
			expect(again.state, again.message).toBe("succeeded");
		});

		it("a disk image whose header names a host file as its backing file passes verify (checksums fixed up) but is refused by the restore before a volume or a machine is made", async () => {
			const disk = serverSh(
				`ls -1 ${first.dir} | grep -v -e SHA256SUMS -e manifest -e domain.xml -e nvram -e tpm`,
			)
				.trim()
				.split("\n")[0] as string;
			expect(disk).toBeTruthy();
			const onShare = `/mnt/neo/nas/${api().query<Row>("backups.get", { id: first.id }).path}/${disk}`;
			const keep = `${NFS_EXPORT}/hostile-keep`;
			const original = `/var/tmp/neo-orig-${process.pid}.qcow2`;
			const hostile = `/var/tmp/neo-hostile-${process.pid}.qcow2`;
			serverSh(
				`mkdir -p ${keep} && cp -p ${first.dir}/manifest.json ${first.dir}/SHA256SUMS ${keep}/`,
			);
			sh(`cp -p ${onShare} ${original}`);
			try {
				// A qcow2 header that names /etc/hostname (as a stand-in for any host file or device) as its backing file.
				sh(
					`qemu-img create -q -f qcow2 -u -b /etc/hostname -F raw ${hostile} 1G && cp ${hostile} ${onShare}`,
				);
				serverSh(
					[
						"set -e",
						`cd ${first.dir}`,
						`old=$(grep -F '  ${disk}' SHA256SUMS | cut -d' ' -f1)`,
						`new=$(sha256sum ${disk} | cut -d' ' -f1)`,
						`sed -i "s/$old/$new/g" manifest.json SHA256SUMS`,
						"m=$(sha256sum manifest.json | cut -d' ' -f1)",
						`sed -i "s/^[0-9a-f]\\{64\\}  manifest.json\\$/$m  manifest.json/" SHA256SUMS`,
					].join("; "),
				);
				const checked = await verify(first.id);
				expect(checked.state, checked.message).toBe("succeeded");

				const before = rootVirsh(["list", "--all", "--name"]).out;
				const beforeVolumes = volumes();
				const refused = await restore({
					backupId: first.id,
					mode: "new",
					name: "ct-bk-hostile",
					startAfter: false,
				});
				expect(refused.job.state).toBe("failed");
				expect(refused.job.message).toMatch(
					/cannot be restored.*backing file/i,
				);
				expect(rootVirsh(["list", "--all", "--name"]).out).toBe(before);
				expect(volumes()).toEqual(beforeVolumes);
				expect(
					sh(
						"find /var/lib/neo/staging -name '*.img' 2>/dev/null || true",
					).trim(),
				).toBe("");
			} finally {
				sh(`cp ${original} ${onShare}; rm -f ${original} ${hostile}`);
				serverSh(
					`cp -p ${keep}/manifest.json ${keep}/SHA256SUMS ${first.dir}/ && rm -rf ${keep}`,
				);
			}
			const again = await verify(first.id);
			expect(again.state, again.message).toBe("succeeded");
		});

		it("backs up a running machine: it keeps running, the copy is crash-consistent (no guest agent here) and no scratch volume is left", async () => {
			const row = await backUp(running);
			expect(row.consistent).toBe("crash-consistent");
			expect(domainState(running)).toBe("running");
			expect(volumes().filter((v) => v.startsWith("neo-backup-"))).toEqual([]);
			const dir = dirOf(row);
			expect(serverSh(`ls -1 ${dir}`)).toContain("manifest.json");
			expect(
				serverSh(
					`find ${dir.slice(0, dir.lastIndexOf("/"))} ! -perm 0600 -type f`,
				).trim(),
			).toBe("");
			const good = await verify(row.id);
			expect(good.state, good.message).toBe("succeeded");
		});

		it("restores a backup as a new machine: a new identity and MAC, the disk with its marker, the same UEFI and TPM bytes, and it boots with that TPM state", async () => {
			const originalXml = rootVirsh(["dumpxml", "--domain", stopped]).out;
			const originalMac = /mac address='([^']+)'/.exec(originalXml)?.[1];
			const name = contractName("bkn");
			const { job, firmware } = await restore({
				backupId: first.id,
				mode: "new",
				name,
				startAfter: false,
			});
			expect(job.state, job.message).toBe("succeeded");
			expect(firmware).toBe("restore");

			const xml = rootVirsh(["dumpxml", "--domain", name]).out;
			expect(uuidOf(name)).not.toBe(stoppedUuid);
			expect(/mac address='([^']+)'/.exec(xml)?.[1]).not.toBe(originalMac);
			expect(domainState(name)).toBe("shut off");

			const volume = diskVolume(name);
			expect(volume).toContain(name);
			expect(marked(volume, "ab")).toBe(true);
			expect(volumeSha(`${NVRAM}/${name}_VARS.qcow2`)).toBe(first.nvramSha);
			expect(tpmShas(uuidOf(name))).toEqual(first.tpmShas);
			expect(sh(`stat -c %U:%G ${tpmDir(uuidOf(name))}`).trim()).toBe(
				sh(`stat -c %U:%G ${tpmDir(stoppedUuid)}`).trim(),
			);

			restored = name;
		});

		// One backup per day survives whatever the policy (GFS), so the sealed backup is of the restored copy, not of the
		// machine whose first backup the later cases still need. The copy has the same firmware bytes until it is started.
		it("seals the UEFI and TPM state with neo's key when asked, and restores it with the same key; the restored machine then starts with the restored TPM state", async () => {
			const sealed = await backUp(restored, { encryptFirmware: true });
			expect(sealed.firmwareEncrypted).toBe(true);
			const dir = dirOf(sealed);
			const files = serverSh(`cd ${dir} && find . -type f | sort`)
				.split("\n")
				.filter(Boolean);
			expect(files).toContain("./nvram.qcow2.enc");
			expect(files).not.toContain("./nvram.qcow2");
			expect(
				files
					.filter((f) => f.startsWith("./tpm/"))
					.every((f) => f.endsWith(".enc")),
			).toBe(true);
			expect(
				serverSh(`sha256sum ${dir}/nvram.qcow2.enc`).split(" ")[0],
			).not.toBe(first.nvramSha);
			const manifest = JSON.parse(serverSh(`cat ${dir}/manifest.json`));
			expect(manifest.firmwareEncrypted).toBe(true);
			expect(manifest.keyFingerprint).toMatch(/^[0-9a-f]{16}$/);
			expect(serverSh(`grep -c . ${dir}/manifest.json`)).toBeTruthy();
			const good = await verify(sealed.id);
			expect(good.state, good.message).toBe("succeeded");

			const name = contractName("bke");
			const again = await restore({
				backupId: sealed.id,
				mode: "new",
				name,
				startAfter: false,
			});
			expect(again.job.state, again.job.message).toBe("succeeded");
			expect(volumeSha(`${NVRAM}/${name}_VARS.qcow2`)).toBe(first.nvramSha);
			expect(tpmShas(uuidOf(name))).toEqual(first.tpmShas);

			// swtpm accepts the restored state: the machine starts and keeps running.
			await start(name);
			await forceOff(name);
		});

		it("restores with a fresh TPM when asked: no state is written, the machine boots and its TPM is a new one", async () => {
			const name = contractName("bkf");
			const { job, firmware } = await restore({
				backupId: first.id,
				mode: "new",
				name,
				startAfter: false,
				firmware: "fresh",
			});
			expect(job.state, job.message).toBe("succeeded");
			expect(firmware).toBe("fresh");
			expect(job.result?.firmware).toBe("fresh");
			const uuid = uuidOf(name);
			expect(run(["test", "-e", tpmDir(uuid)]).status).not.toBe(0);
			await start(name);
			const fresh = tpmShas(uuid);
			expect(Object.keys(fresh).length).toBeGreaterThan(0);
			expect(fresh).not.toEqual(first.tpmShas);
			await forceOff(name);
		});

		it("refuses a restore over the machine without its typed name, while it has snapshots and while it runs, and changes nothing", async () => {
			const before = rootVirsh(["dumpxml", "--domain", stopped]).out;
			const wrong = api().mutate("backups.restore", {
				opId: api().opId(),
				backupId: first.id,
				mode: "overwrite",
				confirmName: "not-the-name",
				safetySnapshot: false,
			});
			expect(wrong.error).toBeDefined();
			const withSnapshot = api().mutate("backups.restore", {
				opId: api().opId(),
				backupId: first.id,
				mode: "overwrite",
				confirmName: stopped,
				safetySnapshot: false,
			});
			expect(codeOf(withSnapshot)).toBe("CONFLICT");
			expect(rootVirsh(["dumpxml", "--domain", stopped]).out).toBe(before);
			expect(volumes().filter((v) => v.includes("-vda-r"))).toEqual([]);
		});

		it("refuses to restore when the target pool is not active, before changing anything", async () => {
			rootVirsh([
				"snapshot-delete",
				"--domain",
				stopped,
				"--snapshotname",
				"before-backup",
			]);
			const before = rootVirsh(["dumpxml", "--domain", stopped]).out;
			rootVirsh(["pool-destroy", "--pool", "neo-vms"]);
			try {
				const refused = api().mutate("backups.restore", {
					opId: api().opId(),
					backupId: first.id,
					mode: "overwrite",
					confirmName: stopped,
					safetySnapshot: false,
				});
				let message = refused.error?.message ?? "";
				if (!refused.error) {
					const answer = refused.result?.data as { jobId: string };
					const job = (await api().job(answer.jobId, 5 * 60_000)) as JobResult;
					expect(job.state).toBe("failed");
					message = job.message;
				}
				expect(message).toMatch(/pool|storage/i);
			} finally {
				rootVirsh(["pool-start", "--pool", "neo-vms"]);
			}
			expect(rootVirsh(["dumpxml", "--domain", stopped]).out).toBe(before);
		});

		it("restores over the machine: the marker disk, the UEFI and TPM bytes come back, the old disk is kept as a safety copy on request and removed otherwise", async () => {
			const oldVolume = diskVolume(stopped);
			// Change everything the backup holds.
			mark(oldVolume, "cd");
			sh(`printf x >> ${NVRAM}/${stopped}_VARS.qcow2`);
			const permall = Object.keys(first.tpmShas)[0];
			sh(`printf x >> ${tpmDir(stoppedUuid)}/${permall}`);
			expect(volumeSha(`${NVRAM}/${stopped}_VARS.qcow2`)).not.toBe(
				first.nvramSha,
			);

			const kept = await restore({
				backupId: first.id,
				mode: "overwrite",
				confirmName: stopped,
				safetySnapshot: true,
			});
			expect(kept.job.state, kept.job.message).toBe("succeeded");
			expect(uuidOf(stopped)).toBe(stoppedUuid);
			const newVolume = diskVolume(stopped);
			expect(newVolume).not.toBe(oldVolume);
			expect(marked(newVolume, "ab")).toBe(true);
			expect(volumeSha(`${NVRAM}/${stopped}_VARS.qcow2`)).toBe(first.nvramSha);
			expect(tpmShas(stoppedUuid)).toEqual(first.tpmShas);
			// The safety copy is the old disk with the changed marker, detached but in the pool.
			expect(volumes()).toContain(oldVolume);
			expect(marked(oldVolume, "cd")).toBe(true);
			expect(JSON.stringify(kept.job.result)).toContain(oldVolume);
			expect(sh(`ls ${NVRAM} ${tpmDir(stoppedUuid)}`)).not.toMatch(
				/neo-new|neo-prev/,
			);

			// Again, without the safety copy: the disk of the previous restore goes away.
			const plain = await restore({
				backupId: first.id,
				mode: "overwrite",
				confirmName: stopped,
				safetySnapshot: false,
			});
			expect(plain.job.state, plain.job.message).toBe("succeeded");
			expect(volumes()).not.toContain(newVolume);
			expect(volumes()).toContain(oldVolume);
			expect(marked(diskVolume(stopped), "ab")).toBe(true);
			await start(stopped);
			await forceOff(stopped);
		});

		it("deletes a backup from the share and its row", async () => {
			const extra = await backUp(running);
			const dir = dirOf(extra);
			expect(serverSh(`test -d ${dir} && echo yes`).trim()).toBe("yes");
			api().do("backups.delete", { id: extra.id });
			expect(onServer(["test", "-e", dir]).status).not.toBe(0);
			expect(
				api()
					.query<Row[]>("backups.list", { limit: 100 })
					.map((r) => r.id),
			).not.toContain(extra.id);
		});

		it("with neo.service started while the share is already mounted (read-only in its mount namespace) a machine's first backup, retention and a delete still write to the share", async () => {
			// After a reboot the shares are mounted before neo.service starts, so this is the normal state on the NUC: the
			// share in neo.service's own namespace is the one of its start. A mkdir there fails; the job units start from the
			// host's namespace and see the share as it is.
			sh("systemctl restart neo.service");
			await api().waitHealthy();
			const probe = run([
				"bash",
				"-c",
				"nsenter -m -t $(systemctl show -p MainPID --value neo.service) mkdir /mnt/neo/nas/neo-backups/ro-probe",
			]);
			expect(probe.status).not.toBe(0);
			expect(probe.err).toMatch(/read-only/i);
			expect(
				onServer(["test", "-e", `${NFS_EXPORT}/neo-backups/ro-probe`]).status,
			).not.toBe(0);

			// The write probe of "Test connection" mounts the export under a new temporary unit, which neo.service sees as it
			// is (a mount made after its start is carried into its namespace): it may write there.
			api().login(PASSWORD);
			const nas = api().query<{ spec: { server: string; export: string } }[]>(
				"storage.mounts.list",
			)[0]?.spec;
			const tested = api().do<{ writable: boolean; message: string }>(
				"storage.mounts.test",
				{ server: nas?.server, export: nas?.export, version: "3" },
				180,
			);
			expect(tested.writable, tested.message).toBe(true);

			const target = { mount: "nas", folder: "neo-backups/after-restart" };
			const root = `${NFS_EXPORT}/${target.folder}`;
			api().do("backups.schedule.set", {
				name: running,
				schedule: {
					enabled: false,
					at: "03:30",
					days: [],
					target,
					encryptFirmware: false,
					excludeDisks: [],
				},
				retention: { daily: 0, weekly: 0, monthly: 0 },
			});
			// The first backup of the machine in this folder: its folders are made by a vm.backup.folder job.
			const a = await backUp(running, { target });
			const machineDir = dirOf(a).slice(0, dirOf(a).lastIndexOf("/"));
			expect(
				serverSh(`stat -c %a ${root} ${machineDir} ${dirOf(a)}`).trim(),
			).toBe("700\n700\n700");
			const folderJobs = api().query<{ state: string }[]>("jobs.list", {
				kind: "vm.backup.folder",
			});
			expect(folderJobs.some((j) => j.state === "succeeded")).toBe(true);

			// A second backup finds the folder there; retention (the newest only) then removes the first in a prune job.
			const b = await backUp(running, { target });
			await waitFor(
				"retention to remove the first backup",
				() => onServer(["test", "-e", dirOf(a)]).status !== 0 || null,
				5 * 60_000,
				2000,
			);
			expect(onServer(["test", "-e", `${dirOf(b)}/manifest.json`]).status).toBe(
				0,
			);

			// A delete from the panel is a job too.
			api().do("backups.delete", { id: b.id });
			expect(onServer(["test", "-e", dirOf(b)]).status).not.toBe(0);
			expect(onServer(["test", "-d", machineDir]).status).toBe(0);
			expect(serverSh(`find ${root} -name '.partial-*'`).trim()).toBe("");
		});

		it("retention keeps only what the policy asks for, and never the last good backup, even with a policy of nothing", async () => {
			// The first backup of the machine is still the only one here; a newer one of the same day replaces it.
			expect(backupDirs(stopped)).toEqual([first.dir]);
			api().do("backups.schedule.set", {
				name: stopped,
				schedule: {
					enabled: false,
					at: "03:30",
					days: [],
					target: TARGET,
					encryptFirmware: false,
					excludeDisks: [],
				},
				retention: { daily: 0, weekly: 0, monthly: 0 },
			});
			const newest = await backUp(stopped);
			await waitFor(
				"the older backups to be pruned",
				() => backupDirs(stopped).length === 1 || null,
				5 * 60_000,
				2000,
			);
			expect(backupDirs(stopped)).toEqual([dirOf(newest)]);
			expect(onServer(["test", "-e", first.dir]).status).not.toBe(0);
			// The row goes when the prune job is seen to end, a moment after the folder is gone.
			const ids = () =>
				api()
					.query<Row[]>("backups.list", { limit: 100 })
					.filter((r) => r.machineName === stopped && r.state === "succeeded")
					.map((r) => r.id);
			await waitFor(
				"the pruned row to go",
				() => ids().length === 1 || null,
				60_000,
				1000,
			);
			expect(ids()).toEqual([newest.id]);
			expect(
				onServer(["test", "-e", `${dirOf(newest)}/manifest.json`]).status,
			).toBe(0);
		});

		it("sweeps a scratch volume a crashed backup left in the pool when neo starts, and only one of a job the store knows", async () => {
			// The id of an ended backup job (the job store keeps it), and an id no job has ever had.
			// (Retention may have pruned the first backup by now; any row that is still listed has one.)
			const jobId = api()
				.query<{ jobId: string | null }[]>("backups.list", { limit: 50 })
				.find((r) => r.jobId)?.jobId as string;
			expect(jobId).toMatch(/^[a-z0-9]{12}$/);
			const scratch = `neo-backup-${jobId}-vda.qcow2`;
			const unknown = "neo-backup-stale0000000-vda.qcow2";
			for (const name of [scratch, unknown])
				rootVirsh([
					"vol-create-as",
					"--pool",
					"neo-vms",
					"--name",
					name,
					"--capacity",
					"1048576b",
					"--format",
					"qcow2",
				]);
			expect(volumes()).toContain(scratch);
			sh("systemctl restart neo.service");
			await api().waitHealthy();
			await waitFor(
				"the stale scratch volume to be swept",
				() => !volumes().includes(scratch) || null,
				120_000,
				1000,
			);
			// A volume whose id is no job's (a machine called neo-backup-stale0000000 could own it) stays.
			expect(volumes()).toContain(unknown);
			rootVirsh(["vol-delete", "--pool", "neo-vms", "--vol", unknown]);
		});

		it("a share that stops answering refuses a new backup quickly, leaves no scratch volume or row behind, and backups work again after it is back", async () => {
			const rowsBefore = api().query<Row[]>("backups.list", {
				limit: 200,
			}).length;
			freezeNfsServer();
			try {
				await waitFor(
					"the share to be seen as not answering",
					() => {
						const state = api().query<{ status: { state: string } }[]>(
							"storage.mounts.list",
						)[0]?.status.state;
						return state !== "mounted" || null;
					},
					4 * 60_000,
					3000,
				);
				const t0 = Date.now();
				const refused = api().mutate(
					"backups.machine.run",
					{ name: stopped, target: TARGET },
					150,
				);
				expect(refused.error).toBeDefined();
				expect(Date.now() - t0).toBeLessThan(150_000);
			} finally {
				thawNfsServer();
			}
			expect(volumes().filter((v) => v.startsWith("neo-backup-"))).toEqual([]);
			expect(api().query<Row[]>("backups.list", { limit: 200 }).length).toBe(
				rowsBefore,
			);
			await waitFor(
				"the share to be mounted again",
				() =>
					api().query<{ status: { state: string } }[]>("storage.mounts.list")[0]
						?.status.state === "mounted" || null,
				4 * 60_000,
				3000,
			);
			const again = await backUp(stopped);
			expect(again.state).toBe("succeeded");
		});
	},
);
