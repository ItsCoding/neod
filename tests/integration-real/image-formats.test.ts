import { execFileSync } from "node:child_process";
import { Readable } from "node:stream";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { minimalSpec } from "../../packages/host/src/contract/vm.contract.js";
import type { VmDriver } from "../../packages/host/src/ports.js";
import { createRealVm } from "../../packages/host/src/real/libvirt.js";
import { container, run, sh, skipRealHost } from "./helpers.js";
import {
	dockerExec,
	dockerSpawn,
	ensureVmHost,
	removeContractLeftovers,
	rootVirsh,
} from "./vm-host.js";

// C-1 / I-1 of the second-box review, on box 1's own driver (the same driver the agent of a second box uses), on real libvirt 11.
//
// libvirt keeps no format for a file of a directory pool: it looks at the first bytes, and `vol-clone`, `vol-create-from` and
// `vol-resize` run qemu-img as root with what it saw. A guest writes the first bytes of its raw disk. Each head below makes libvirt 11
// take a raw volume for an image that names a file of the host (the secret, root's 0600), and libvirt's own copy then holds the
// secret, or its resize grows the named data file (fix4-repro-before.log). The driver goes by the format its caller declares, so
// none of that happens, and the raw disk stays usable: copied, grown, converted to raw, its machine expanded and backed up.

const W = "/var/tmp/ct-fmt";
const POOL = "/var/lib/libvirt/images/neo-vms";
const MARK = "CT-FMT-SECRET-MARKER";
const MIB = 2 ** 20;

/** Every format libvirt 11.3 takes a file for that names another file of the host, and how to make that head in the dev target. */
const HEADS: Record<string, string> = {
	qcow2: `qemu-img create -q -f qcow2 -b ${W}/secret -F raw ${W}/h-qcow2 8M`,
	// the data file name is set to the copy of the secret afterwards (same length as the made name)
	qcow2df: `qemu-img create -q -f qcow2 -o data_file=${W}/dfmade00,data_file_raw=on ${W}/h-qcow2df 1M && sed -i "s|${W}/dfmade00|${W}/datafile|" ${W}/h-qcow2df`,
	// qcow version 1: qemu-img 10 makes none with a backing file, so the 48-byte header is written by hand (L1 table at 4096)
	qcow: `perl -e 'print pack("a4 N Q> N N Q> C C n N Q>", "QFI\\xfb", 1, 48, length($ARGV[0]), 0, 8388608, 12, 9, 0, 0, 4096), $ARGV[0]' ${W}/secret > ${W}/h-qcow`,
	qed: `qemu-img create -q -f qed -b ${W}/secret -F raw ${W}/h-qed 8M`,
	// a KDMV header with capacity 0 and an embedded descriptor whose FLAT extent is the secret
	vmdk: [
		`qemu-img create -q -f vmdk -o subformat=monolithicSparse ${W}/h-vmdk 8M`,
		`dd if=/dev/zero of=${W}/h-vmdk bs=1 seek=12 count=8 conv=notrunc status=none`,
		`dd if=/dev/zero of=${W}/h-vmdk bs=512 seek=1 count=20 conv=notrunc status=none`,
		`printf '# Disk DescriptorFile\\nversion=1\\nCID=12345678\\nparentCID=ffffffff\\ncreateType="monolithicFlat"\\n\\nRW 2048 FLAT "${W}/secret" 0\\n\\nddb.adapterType = "ide"\\n' > ${W}/desc`,
		`dd if=${W}/desc of=${W}/h-vmdk bs=512 seek=1 conv=notrunc status=none`,
	].join(" && "),
	// libvirt still probes the old COW format (QEMU has no driver for it any more)
	cow: `{ printf 'OOOM\\0\\0\\0\\2'; printf '%s' ${W}/secret; head -c 2000 /dev/zero; } > ${W}/h-cow`,
};

const bytesOf = (path: string): Buffer =>
	execFileSync("docker", ["exec", container, "cat", path], {
		maxBuffer: 64 * MIB,
	});
/** grep looked through the file and found no marker: status 1 and no message. A file it cannot read is status 2. */
const expectNoMarker = (path: string): void => {
	expect(run(["grep", "-a", "-q", MARK, path])).toEqual({
		status: 1,
		out: "",
		err: "",
	});
};
/** Size and content of the two files a head names: they must never change. */
const named = (): string =>
	sh(
		`stat -c %s ${W}/secret ${W}/datafile; sha256sum ${W}/secret ${W}/datafile`,
	);
const sizeOf = (path: string): number =>
	Number(run(["stat", "-c", "%s", path]).out.trim());
const libvirtSees = (volume: string): string =>
	/<format type='([^']+)'\/>/.exec(
		rootVirsh(["vol-dumpxml", "--pool", "neo-vms", volume]).out,
	)?.[1] ?? "";

/** A raw volume of the pool whose first bytes are a head, as a guest would have written them into its disk. */
async function rawWithHead(
	driver: VmDriver,
	name: string,
	head: string,
): Promise<void> {
	const data = bytesOf(`${W}/h-${head}`);
	await driver.createVolume("neo-vms", name, 8 * MIB, "raw");
	await driver.writeVolume("neo-vms", name, data.length, Readable.from([data]));
}

describe.skipIf(skipRealHost)(
	"the declared format decides, never the content (real libvirt, box 1's driver)",
	() => {
		const driver = createRealVm({ exec: dockerExec, spawn: dockerSpawn });
		let before = "";

		beforeAll(() => {
			ensureVmHost();
			removeContractLeftovers();
			sh(
				`rm -rf ${W} && mkdir -p ${W} && yes ${MARK} | head -c 1048576 > ${W}/secret && chmod 600 ${W}/secret && cp ${W}/secret ${W}/datafile`,
			);
			for (const make of Object.values(HEADS)) sh(make);
			before = named();
		}, 900_000);
		afterAll(() => {
			removeContractLeftovers();
			run(["rm", "-rf", W]);
		});

		test.each(Object.keys(HEADS))(
			"a raw volume that holds a %s head: copied, converted to raw and grown as bytes; never qcow2; the named files are untouched",
			async (head) => {
				const v = `ct-fmt-${head}.img`;
				await rawWithHead(driver, v, head);
				// the test does show the hole: libvirt takes this raw volume for the format of its head
				expect(libvirtSees(v)).toBe(head === "qcow2df" ? "qcow2" : head);
				const source = bytesOf(`${POOL}/${v}`);

				const copy = `ct-fmt-${head}-copy.img`;
				await driver.cloneVolume("neo-vms", v, copy, "raw");
				expectNoMarker(`${POOL}/${copy}`);
				expect(bytesOf(`${POOL}/${copy}`).equals(source)).toBe(true);

				const raw = `ct-fmt-${head}-conv.img`;
				await driver.convertVolume(
					{ pool: "neo-vms", volume: v, format: "raw" },
					{ pool: "neo-vms", volume: raw, format: "raw" },
				);
				expect(bytesOf(`${POOL}/${raw}`).equals(source)).toBe(true);
				await expect(
					driver.convertVolume(
						{ pool: "neo-vms", volume: v, format: "raw" },
						{
							pool: "neo-vms",
							volume: `ct-fmt-${head}.qcow2`,
							format: "qcow2",
						},
					),
				).rejects.toMatchObject({ code: "INVALID" });
				if (head !== "qcow2" && head !== "qcow2df")
					await expect(
						driver.cloneVolume("neo-vms", v, `ct-fmt-${head}-q.qcow2`, "qcow2"),
					).rejects.toMatchObject({ code: "INVALID" });

				await driver.resizeVolume("neo-vms", v, 16 * MIB, "raw");
				expect(sizeOf(`${POOL}/${v}`)).toBe(16 * MIB);
				expect(bytesOf(`${POOL}/${v}`).subarray(0, source.length)).toEqual(
					source,
				);
				expect(named()).toBe(before);
				for (const name of [v, copy, raw])
					await driver.deleteVolume("neo-vms", name);
			},
			300_000,
		);

		test("a stopped machine whose raw disk a guest gave a qcow2 head with a data file: expanded as raw, backed up only as raw; the data file stays as it was", async () => {
			const n = "ct-fmt-m";
			const disk = `${n}-disk0.img`;
			await rawWithHead(driver, disk, "qcow2df");
			const spec = minimalSpec(n, await driver.capabilities());
			await driver.define({
				...spec,
				disks: spec.disks.map((d) => ({
					...d,
					volume: disk,
					format: "raw" as const,
				})),
			});
			try {
				// the machine view measures the raw disk by its file, not by the header's claim (1 MiB)
				const shown = (await driver.get(n))?.disks[0]?.capacityBytes;
				expect(shown).toBe(8 * MIB);
				await driver.expandDisk(n, "vda", 24 * MIB);
				expect(sizeOf(`${POOL}/${disk}`)).toBe(24 * MIB);
				expect((await driver.get(n))?.disks[0]?.capacityBytes).toBe(24 * MIB);
				// a copy of a stopped machine converts to qcow2, which this content cannot be without being read as an image
				await expect(
					driver.backupDisk(n, "vda", {
						id: "ct0fmt000001",
						quiesce: false,
						scratchDir: POOL,
					}),
				).rejects.toMatchObject({ code: "INVALID" });
				expect(named()).toBe(before);
			} finally {
				removeContractLeftovers();
			}
		}, 300_000);
	},
);
