import { describe, expect, test } from "vitest";
import {
	hideAddress,
	hideMountOptions,
	hideRiskKey,
	hideUserinfo,
} from "./stack-secrets.js";

describe("mount options", () => {
	test.each([
		["addr=192.168.1.9,vers=3.0,ro", "addr=192.168.1.9,vers=3.0,ro"],
		[
			"username=user,password=Zq7,domain=home",
			"username=user,password=[redacted],domain=home",
		],
		["user=name%Zq7", "user=name%[redacted]"],
		["pass=Zq7,,ro,soft", "pass=[redacted],,[redacted],soft"],
		["password=Zq7,Yt5", "password=[redacted],[redacted]"],
		[
			"somethingnew=Zq7,lowerdir=/a:/b",
			"somethingnew=[redacted],lowerdir=/a:/b",
		],
	])("%s", (options, shown) => {
		expect(hideMountOptions(options)).toBe(shown);
		expect(hideMountOptions(shown)).toBe(shown);
	});
});

describe("addresses", () => {
	test.each([
		["udp://192.168.1.9:514", "udp://192.168.1.9:514"],
		["unixgram:///dev/log", "unixgram:///dev/log"],
		["192.168.1.9:24224", "192.168.1.9:24224"],
		[
			"http://u:p/a@ss@host:3100/push?token=x",
			"http://[redacted]@host:3100/[redacted]",
		],
		["https://host/services/collector/Zq7", "https://host/[redacted]"],
		["https://host?token=Zq7", "https://host/[redacted]"],
		["u:Zq7@host:514", "[redacted]@host:514"],
	])("%s", (address, shown) => {
		expect(hideAddress(address)).toBe(shown);
		expect(hideAddress(shown)).toBe(shown);
	});

	test.each([
		["//user:Zq/7@nas/share", "//[redacted]@nas/share"],
		["//token@nas/share", "//[redacted]@nas/share"],
		["mounts //nas:445/a@b and /srv/a@b", "mounts //nas:445/a@b and /srv/a@b"],
	])("the user of %s", (text, shown) => {
		expect(hideUserinfo(text)).toBe(shown);
		expect(hideUserinfo(shown)).toBe(shown);
	});
});

describe("a stored key", () => {
	const more = "\u001fwrite;0123456789abcdef;web";

	test("keeps what says how it is used, and is left alone when it holds no password", () => {
		expect(
			hideRiskKey(
				`volume_mount|(project)|a:{"o":"password=Zq7","type":"cifs"}${more}`,
			),
		).toBe(
			`volume_mount|(project)|a:{"o":"password=[redacted]","type":"cifs"}${more}`,
		);
		for (const key of [
			"privileged|web|true",
			`bind_outside_roots|web|/opt/a|b${more}`,
			"volume_mount|(project)|a:driver=rclone",
		])
			expect(hideRiskKey(key)).toBe(key);
	});

	test("of a device reservation names its driver options only", () => {
		expect(hideRiskKey('devices|web|gpus:[{"options":{"a":"Zq7"}}]')).toBe(
			'devices|web|gpus:[{"options":{"a":"[redacted]"}}]',
		);
	});
});
