import {
	chmod,
	mkdir,
	mkdtemp,
	rm,
	symlink,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRealVm } from "@neo/host";

/**
 * The real driver over a virsh that only answers from a table, with one machine that is off and has a disc from the share's ISO folder. For
 * the starts nobody clicks: `closed` is a folder neod may not enter (not as root, who may), `link` a disc that is a link.
 */
export async function startRig(machine: string, disc: "closed" | "link") {
	const share = await mkdtemp(join(tmpdir(), "neo-start-"));
	const isos = join(share, "isos");
	await mkdir(isos);
	if (disc === "link") await symlink("/etc/hostname", join(isos, "a.iso"));
	else {
		await writeFile(join(isos, "a.iso"), "disc");
		await chmod(isos, 0o000);
	}
	const answers: Record<string, string> = {
		[`domstate --domain ${machine} --reason`]: "shut off (shutdown)\n",
		[`dominfo --domain ${machine}`]: "Autostart:      disable\n",
		[`dumpxml --domain ${machine}`]: `<domain type='kvm'><name>${machine}</name><uuid>0f1e2d3c-4b5a-4968-8777-665544332211</uuid><memory unit='KiB'>1048576</memory><vcpu>1</vcpu><os><type arch='x86_64' machine='q35'>hvm</type></os><devices><disk type='volume' device='cdrom'><driver name='qemu' type='raw'/><source pool='neo-nas' volume='a.iso'/><target dev='sda' bus='sata'/><readonly/></disk></devices></domain>`,
		"pool-dumpxml --pool neo-nas": `<pool type='dir'><name>neo-nas</name><target><path>${isos}</path></target></pool>`,
		[`start --domain ${machine}`]: "",
	};
	let starts = 0;
	const log: string[] = [];
	const vm = createRealVm({
		exec: async (_file, args) => {
			const key = args.slice(2).join(" ");
			const stdout = answers[key];
			if (stdout === undefined)
				return { code: 1, stdout: "", stderr: `error: not scripted: ${key}` };
			if (key.startsWith("start ")) starts += 1;
			return { code: 0, stdout, stderr: "" };
		},
	});
	vm.onDiscLook?.({ log: (text) => log.push(text) });
	return {
		vm,
		log,
		starts: () => starts,
		done: async () => {
			await chmod(isos, 0o700);
			await rm(share, { recursive: true, force: true });
		},
	};
}
