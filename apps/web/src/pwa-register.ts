/**
 * Registers the service worker (`public/sw.js`, which only serves the Drop share target), in a production build only: the dev
 * server and the tests have no use for it, and a worker that stays behind makes development confusing. Failure is silent: the
 * panel works without it, only "Share to neo" from the OS menu does not.
 */
export function registerServiceWorker(
	env: { prod: boolean } = { prod: import.meta.env.PROD },
	nav: Pick<Navigator, "serviceWorker"> | undefined = typeof navigator ===
	"undefined"
		? undefined
		: navigator,
): void {
	if (!env.prod || !nav || !("serviceWorker" in nav)) return;
	void nav.serviceWorker.register("/sw.js", { scope: "/" }).catch(() => {});
}

// ---- Web Push (B7): this browser's subscription to neo's own push messages ----

/** What the server needs of a browser subscription. */
export interface PushKeys {
	endpoint: string;
	p256dh: string;
	auth: string;
}

/** The pieces of the browser the push helpers use (a seam for tests). */
export interface PushEnv {
	registration(): Promise<
		| {
				pushManager: {
					getSubscription(): Promise<PushSubscription | null>;
					subscribe(options: {
						userVisibleOnly: boolean;
						applicationServerKey: BufferSource;
					}): Promise<PushSubscription>;
				};
		  }
		| undefined
	>;
	notification:
		| {
				permission: NotificationPermission;
				requestPermission(): Promise<NotificationPermission>;
		  }
		| undefined;
}

const browserEnv = (): PushEnv => ({
	registration: async () => {
		if (typeof navigator === "undefined" || !("serviceWorker" in navigator))
			return undefined;
		const known = await navigator.serviceWorker.getRegistration("/");
		if (known?.active) return known;
		// The worker registers when the page loads and may not be active yet; a build that never registers one has nothing to wait for.
		return Promise.race([
			navigator.serviceWorker.ready,
			new Promise<undefined>((resolve) => setTimeout(resolve, 4000)),
		]);
	},
	notification: typeof Notification === "undefined" ? undefined : Notification,
});

/** Why push cannot be turned on here, or null when it can (a worker is registered and the browser has push and notifications). */
export async function pushUnavailableReason(
	env: PushEnv = browserEnv(),
): Promise<string | null> {
	if (!env.notification)
		return "This browser has no notifications. On an iPhone or iPad, add neod to the Home Screen first and open it from there.";
	const registration = await env.registration();
	if (!registration)
		return "The app's background part is not running here. Reload the page, or open neod from the installed app.";
	if (!("pushManager" in registration))
		return "This browser cannot receive push messages.";
	return null;
}

const toKeys = (sub: PushSubscription): PushKeys => {
	const json = sub.toJSON();
	return {
		endpoint: sub.endpoint,
		p256dh: json.keys?.p256dh ?? "",
		auth: json.keys?.auth ?? "",
	};
};

/** This browser's current push subscription, if it has one. */
export async function currentPushSubscription(
	env: PushEnv = browserEnv(),
): Promise<PushKeys | null> {
	const registration = await env.registration();
	const sub = await registration?.pushManager.getSubscription();
	return sub ? toKeys(sub) : null;
}

/** The base64url of the server's public key as the bytes `subscribe` wants. */
export function applicationServerKey(key: string): Uint8Array<ArrayBuffer> {
	const base64 = key.replace(/-/g, "+").replace(/_/g, "/");
	const raw = atob(base64.padEnd(Math.ceil(base64.length / 4) * 4, "="));
	return Uint8Array.from(raw, (c) => c.charCodeAt(0));
}

export type PushPermissionResult =
	| { ok: true; keys: PushKeys }
	| {
			ok: false;
			reason: "denied" | "dismissed" | "unavailable";
			message: string;
	  };

/**
 * Asks for the permission (a click is needed: the browser refuses otherwise) and subscribes this browser with the server's public
 * key. The subscription is made again when the browser had one from another key.
 */
export async function subscribeThisDevice(
	publicKey: string,
	env: PushEnv = browserEnv(),
): Promise<PushPermissionResult> {
	const reason = await pushUnavailableReason(env);
	if (reason) return { ok: false, reason: "unavailable", message: reason };
	const notification = env.notification as NonNullable<PushEnv["notification"]>;
	let permission = notification.permission;
	if (permission === "default")
		permission = await notification.requestPermission();
	if (permission === "denied")
		return {
			ok: false,
			reason: "denied",
			message:
				"Notifications are blocked for this site. Allow them in the browser's site settings, then try again.",
		};
	if (permission !== "granted")
		return {
			ok: false,
			reason: "dismissed",
			message: "The permission was not given. Try again and choose Allow.",
		};
	const registration = await env.registration();
	if (!registration)
		return {
			ok: false,
			reason: "unavailable",
			message: "The app's background part is not running here.",
		};
	const sub = await registration.pushManager.subscribe({
		userVisibleOnly: true,
		applicationServerKey: applicationServerKey(publicKey),
	});
	return { ok: true, keys: toKeys(sub) };
}

/** Ends this browser's push subscription; the endpoint it had, or null when it had none. */
export async function unsubscribeThisDevice(
	env: PushEnv = browserEnv(),
): Promise<string | null> {
	const registration = await env.registration();
	const sub = await registration?.pushManager.getSubscription();
	if (!sub) return null;
	const endpoint = sub.endpoint;
	await sub.unsubscribe().catch(() => false);
	return endpoint;
}
