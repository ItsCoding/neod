import { describe, expect, test } from "vitest";
import { parseArp } from "./arp.js";

// A real /proc/net/arp of a neo host: LAN on br0, containers on docker0, VMs on NAT on virbr0.
const ARP = `IP address       HW type     Flags       HW address            Mask     Device
192.168.1.1        0x1         0x2         f0:9f:c2:00:00:1a     *        br0
192.168.1.31       0x1         0x0         00:00:00:00:00:00     *        br0
192.168.1.248      0x1         0x2         00:11:32:00:00:03     *        br0
192.168.1.77       0x1         0x2         00:00:00:00:00:00     *        br0
192.168.1.88       0x1         0x6         3c:22:fb:00:00:13     *        br0
172.17.0.2       0x1         0x2         02:42:ac:11:00:02     *        docker0
192.168.122.50   0x1         0x2         52:54:00:12:34:56     *        virbr0
not-an-ip        0x1         0x2         52:54:00:12:34:57     *        br0
192.168.1.9        0x1         0x2         garbage               *        br0
`;

describe("parseArp", () => {
	test("rows of the interface only, MAC in lower case, complete = flag 0x2 and a real MAC", () => {
		expect(parseArp(ARP, "br0")).toEqual([
			{ ip: "192.168.1.1", mac: "f0:9f:c2:00:00:1a", complete: true },
			{ ip: "192.168.1.31", mac: "00:00:00:00:00:00", complete: false },
			{ ip: "192.168.1.248", mac: "00:11:32:00:00:03", complete: true },
			{ ip: "192.168.1.77", mac: "00:00:00:00:00:00", complete: false },
			{ ip: "192.168.1.88", mac: "3c:22:fb:00:00:13", complete: true },
		]);
	});

	test("other interfaces are separate", () => {
		expect(parseArp(ARP, "docker0")).toHaveLength(1);
		expect(parseArp(ARP, "virbr0")[0]?.ip).toBe("192.168.122.50");
		expect(parseArp(ARP, "eth9")).toEqual([]);
	});

	test("an empty file or only the header", () => {
		expect(parseArp("", "br0")).toEqual([]);
		expect(parseArp(ARP.split("\n")[0] ?? "", "br0")).toEqual([]);
	});
});
