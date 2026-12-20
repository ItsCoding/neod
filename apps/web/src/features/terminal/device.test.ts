import { DeviceInfo } from "@neo/shared";
import { describe, expect, it } from "vitest";
import { mockViewport } from "@/test/media";
import { browserName, currentDevice, deviceId } from "./device";

const UA = {
	chrome:
		"Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36",
	edge: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36 Edg/130.0.0.0",
	firefox:
		"Mozilla/5.0 (X11; Linux x86_64; rv:131.0) Gecko/20100101 Firefox/131.0",
	iphone:
		"Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1",
	iosChrome:
		"Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/130.0.0.0 Mobile/15E148 Safari/604.1",
};

describe("deviceId", () => {
	it("is a uuid that stays the same across reloads", () => {
		const first = deviceId();
		expect(DeviceInfo.shape.id.safeParse(first).success).toBe(true);
		expect(deviceId()).toBe(first);
		expect(localStorage.getItem("neo-device-id")).toBe(first);
	});

	it("replaces a stored value that is not a uuid", () => {
		localStorage.setItem("neo-device-id", "not-a-uuid");
		const id = deviceId();
		expect(id).not.toBe("not-a-uuid");
		expect(deviceId()).toBe(id);
	});
});

describe("browserName", () => {
	it.each([
		[UA.chrome, "Chrome"],
		[UA.edge, "Edge"],
		[UA.firefox, "Firefox"],
		[UA.iphone, "Safari"],
		[UA.iosChrome, "Chrome"],
		["curl/8", "Browser"],
	])("%s", (ua, name) => {
		expect(browserName(ua)).toBe(name);
	});
});

describe("currentDevice", () => {
	it("is a desktop from 720 px up and a phone below", () => {
		const viewport = mockViewport(true);
		expect(currentDevice(UA.chrome)).toMatchObject({
			kind: "desktop",
			label: "Desktop · Chrome",
		});
		viewport.setDesktop(false);
		expect(currentDevice(UA.iphone)).toMatchObject({
			kind: "phone",
			label: "Phone · Safari",
		});
	});

	it("is valid DeviceInfo", () => {
		mockViewport(true);
		expect(DeviceInfo.safeParse(currentDevice(UA.firefox)).success).toBe(true);
	});
});
