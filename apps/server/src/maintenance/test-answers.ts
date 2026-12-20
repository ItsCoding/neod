import { readFileSync } from "node:fs";

// Test helper: answers of the collection script. `debian13-none.txt` is the answer from a real Debian 13 (the dev target
// image, offline, so apt has no lists and finds no updates); its dpkg status is cut to the first 300 lines. The helper swaps
// its `lists`, `simulate` and `reboot` sections for the output apt prints on a host with updates.
export const BASE_ANSWER = readFileSync(
	new URL("./fixtures/debian13-none.txt", import.meta.url),
	"utf8",
);

export function answerWith(parts: {
	lists?: string;
	simulate?: string;
	reboot?: string;
}): string {
	let text = BASE_ANSWER;
	if (parts.lists !== undefined)
		text = text.replace(
			/== lists ==\n[\s\S]*?== dpkg ==/,
			`== lists ==\n${parts.lists}== dpkg ==`,
		);
	if (parts.simulate !== undefined)
		text = text.replace(
			/== simulate ==\n[\s\S]*?== reboot ==/,
			`== simulate ==\n${parts.simulate}== reboot ==`,
		);
	if (parts.reboot !== undefined)
		text = text.replace(
			/== reboot ==\n[\s\S]*?== end ==/,
			`== reboot ==\n${parts.reboot}== end ==`,
		);
	return text;
}

export const SECURITY_SIMULATE = `NOTE: This is only a simulation!
      apt-get needs root privileges for real execution.
Reading package lists...
Building dependency tree...
Reading state information...
Calculating upgrade...
The following packages will be upgraded:
  libssl3t64 openssh-server
2 upgraded, 0 newly installed, 0 to remove and 0 not upgraded.
Inst libssl3t64 [3.5.1-1] (3.5.1-1+deb13u1 Debian-Security:13/stable-security [amd64])
Inst openssh-server [1:10.0p1-5] (1:10.0p1-7 Debian:13.1/stable, Debian-Security:13/stable-security [amd64])
Conf libssl3t64 (3.5.1-1+deb13u1 Debian-Security:13/stable-security [amd64])
Conf openssh-server (1:10.0p1-7 Debian:13.1/stable, Debian-Security:13/stable-security [amd64])
`;

export const HELD_BACK_SIMULATE = `Reading package lists...
Calculating upgrade...
The following packages have been kept back:
  linux-image-amd64 linux-headers-amd64
The following packages will be upgraded:
  base-files
1 upgraded, 0 newly installed, 0 to remove and 2 not upgraded.
Inst base-files [13.8] (13.8+deb13u1 Debian:13.1/stable [amd64])
Conf base-files (13.8+deb13u1 Debian:13.1/stable [amd64])
`;
