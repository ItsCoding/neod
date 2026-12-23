import { NeoError } from "@neo/shared";

/**
 * L3: explicit loader and NVRAM paths (never `<os firmware='efi'>`, which cannot be combined with a qcow2 NVRAM on
 * Debian 13). The VARS templates are converted to qcow2 by the installer (stage 65).
 */
export const FIRMWARE = {
	x86_64: {
		code: "/usr/share/OVMF/OVMF_CODE_4M.fd",
		codeSecure: "/usr/share/OVMF/OVMF_CODE_4M.ms.fd",
		vars: "/usr/share/OVMF/OVMF_VARS_4M.qcow2",
		varsSecure: "/usr/share/OVMF/OVMF_VARS_4M.ms.qcow2",
	},
	aarch64: {
		code: "/usr/share/AAVMF/AAVMF_CODE.no-secboot.fd",
		vars: "/usr/share/AAVMF/AAVMF_VARS.qcow2",
	},
} as const;

/** Where libvirt keeps the per-VM NVRAM files it creates from the template. */
export const NVRAM_DIR = "/var/lib/libvirt/qemu/nvram";
/** Where libvirt keeps the state of the emulated TPMs, one folder per machine UUID. */
export const SWTPM_DIR = "/var/lib/libvirt/swtpm";

export function firmwarePaths(
	arch: "x86_64" | "aarch64",
	secureBoot: boolean,
): { loader: string; vars: string; secure: boolean } {
	if (arch === "aarch64") {
		if (secureBoot)
			throw new NeoError("INVALID", "Secure Boot is only available on x86_64");
		return {
			loader: FIRMWARE.aarch64.code,
			vars: FIRMWARE.aarch64.vars,
			secure: false,
		};
	}
	return secureBoot
		? {
				loader: FIRMWARE.x86_64.codeSecure,
				vars: FIRMWARE.x86_64.varsSecure,
				secure: true,
			}
		: {
				loader: FIRMWARE.x86_64.code,
				vars: FIRMWARE.x86_64.vars,
				secure: false,
			};
}
