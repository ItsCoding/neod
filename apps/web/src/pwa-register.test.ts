import { describe, expect, it, vi } from "vitest";
import {
	applicationServerKey,
	currentPushSubscription,
	pushUnavailableReason,
	registerServiceWorker,
	subscribeThisDevice,
	unsubscribeThisDevice,
} from "./pwa-register";

describe("registerServiceWorker", () => {
	const nav = () => {
		const register = vi.fn(() => Promise.resolve({}));
		return { register, nav: { serviceWorker: { register } } as never };
	};

	it("registers /sw.js with scope / in a production build", () => {
		const { register, nav: n } = nav();
		registerServiceWorker({ prod: true }, n);
		expect(register).toHaveBeenCalledWith("/sw.js", { scope: "/" });
	});

	it("does nothing outside production", () => {
		const { register, nav: n } = nav();
		registerServiceWorker({ prod: false }, n);
		expect(register).not.toHaveBeenCalled();
	});

	it("does nothing in a browser without service workers, and ignores a failed registration", async () => {
		expect(() =>
			registerServiceWorker({ prod: true }, {} as never),
		).not.toThrow();
		const failing = {
			serviceWorker: { register: vi.fn(() => Promise.reject(new Error("no"))) },
		} as never;
		expect(() => registerServiceWorker({ prod: true }, failing)).not.toThrow();
		await Promise.resolve();
	});
});

describe("push helpers", () => {
	const make = (
		over: {
			permission?: NotificationPermission;
			ask?: NotificationPermission;
			registered?: boolean;
			existing?: boolean;
		} = {},
	) => {
		const sub = {
			endpoint: "https://fcm.googleapis.com/fcm/send/x",
			toJSON: () => ({ keys: { p256dh: "PK", auth: "AK" } }),
			unsubscribe: vi.fn(async () => true),
		};
		const subscribe = vi.fn(async () => sub as never);
		const registration = {
			pushManager: {
				getSubscription: vi.fn(async () =>
					over.existing ? (sub as never) : null,
				),
				subscribe,
			},
		};
		const requestPermission = vi.fn(async () => over.ask ?? "granted");
		const env = {
			registration: async () =>
				over.registered === false ? undefined : registration,
			notification: {
				permission: over.permission ?? "default",
				requestPermission,
			},
		} as never;
		return { env, subscribe, requestPermission, sub };
	};

	it("turns the server's key into bytes the browser takes", () => {
		expect(Array.from(applicationServerKey("AQID_-8"))).toEqual([
			1, 2, 3, 255, 239,
		]);
	});

	it("asks for the permission, subscribes with the key and returns the keys", async () => {
		const { env, subscribe, requestPermission } = make();
		const r = await subscribeThisDevice("AQID", env);
		expect(requestPermission).toHaveBeenCalled();
		expect(subscribe).toHaveBeenCalledWith({
			userVisibleOnly: true,
			applicationServerKey: expect.any(Uint8Array),
		});
		expect(r).toEqual({
			ok: true,
			keys: {
				endpoint: "https://fcm.googleapis.com/fcm/send/x",
				p256dh: "PK",
				auth: "AK",
			},
		});
	});

	it("does not ask again when it was allowed, and says so when it was blocked or dismissed", async () => {
		const allowed = make({ permission: "granted" });
		await subscribeThisDevice("AQID", allowed.env);
		expect(allowed.requestPermission).not.toHaveBeenCalled();
		const blocked = make({ permission: "denied" });
		const r = await subscribeThisDevice("AQID", blocked.env);
		expect(r).toMatchObject({ ok: false, reason: "denied" });
		expect(blocked.subscribe).not.toHaveBeenCalled();
		const dismissed = make({ ask: "default" });
		expect(await subscribeThisDevice("AQID", dismissed.env)).toMatchObject({
			ok: false,
			reason: "dismissed",
		});
	});

	it("says why push is unavailable: no notifications (iPhone in Safari) or no worker", async () => {
		expect(
			await pushUnavailableReason({
				notification: undefined,
				registration: async () => undefined,
			}),
		).toMatch(/Home Screen/);
		expect(
			await pushUnavailableReason(make({ registered: false }).env),
		).toMatch(/background part/);
		expect(await pushUnavailableReason(make().env)).toBeNull();
	});

	it("reads and ends the current subscription", async () => {
		const { env, sub } = make({ existing: true });
		expect(await currentPushSubscription(env)).toMatchObject({ p256dh: "PK" });
		expect(await unsubscribeThisDevice(env)).toBe(sub.endpoint);
		expect(sub.unsubscribe).toHaveBeenCalled();
		expect(await unsubscribeThisDevice(make().env)).toBeNull();
	});
});
