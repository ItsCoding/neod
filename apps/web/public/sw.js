// neo's service worker. It has TWO jobs: (1) catch the PWA share target (the OS "Share" menu posting to /drop/share), keep the shared
// data in IndexedDB and send the page on to the Drop app, which uploads it through the normal, signed-in, CSRF-protected path.
// It caches nothing and there is no offline mode: every other request is left alone (the browser handles it as if there were no
// worker). The page side of the store is apps/web/src/features/drop/share-store.ts; the two must agree on the names below.
// (2) Show the push messages of neo's own server (backup events) and open their page on a click: see "Push notifications" below.

const DB_NAME = "neo-share";
const STORE = "shares";

function openDb() {
	return new Promise((resolve, reject) => {
		const request = indexedDB.open(DB_NAME, 1);
		request.onupgradeneeded = () => request.result.createObjectStore(STORE);
		request.onsuccess = () => resolve(request.result);
		request.onerror = () => reject(request.error);
	});
}

async function putShare(key, value) {
	const db = await openDb();
	try {
		await new Promise((resolve, reject) => {
			const tx = db.transaction(STORE, "readwrite");
			tx.objectStore(STORE).put(value, key);
			tx.oncomplete = () => resolve();
			tx.onerror = () => reject(tx.error);
			tx.onabort = () => reject(tx.error);
		});
	} finally {
		db.close();
	}
}

const text = (value) => (typeof value === "string" ? value : "");

function randomKey() {
	const bytes = new Uint8Array(16);
	crypto.getRandomValues(bytes);
	return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/** Stores one shared form and answers with the redirect to Drop. `put` is replaceable for tests. */
async function handleShare(request, put = putShare) {
	const form = await request.formData();
	const entry = {
		at: Date.now(),
		title: text(form.get("title")),
		text: text(form.get("text")),
		url: text(form.get("url")),
		files: form
			.getAll("files")
			.filter((value) => typeof value !== "string")
			.map((file) => ({ name: file.name, type: file.type, blob: file })),
	};
	const key = randomKey();
	await put(key, entry);
	const target = new URL("/desktop", new URL(request.url).origin);
	target.searchParams.set("open", "/drop");
	target.searchParams.set("share", key);
	return Response.redirect(target.href, 303);
}

/** The fetch event: only `POST /drop/share` is answered here. */
function onFetch(event, put) {
	const { request } = event;
	if (request.method !== "POST") return;
	if (new URL(request.url).pathname !== "/drop/share") return;
	event.respondWith(handleShare(request, put));
}

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) =>
	event.waitUntil(self.clients.claim()),
);
self.addEventListener("fetch", (event) => onFetch(event));

// ---- Push notifications (B7) ----
// A message from neo's own server (encrypted for this browser, sent with neo's VAPID key). It carries a title, a text, a tag and
// `href`, a path of this panel. The notification shows them and nothing else; a click opens `href`, and only a path of THIS origin:
// anything else (another site, `//host`, a `javascript:` address, a path with a backslash or control character) opens the start page.

const clipText = (value, max) =>
	typeof value === "string" ? value.slice(0, max) : "";

/** The path (with its query) a notification may open: a path of this origin, else "/". */
function safeTarget(href, origin) {
	if (typeof href !== "string" || href.length > 300) return "/";
	if (!href.startsWith("/") || href.startsWith("//")) return "/";
	// biome-ignore lint/suspicious/noControlCharactersInRegex: refusing control characters
	if (/[\\\u0000-\u001f\u007f]/.test(href)) return "/";
	try {
		const url = new URL(href, origin);
		return url.origin === origin ? `${url.pathname}${url.search}` : "/";
	} catch {
		return "/";
	}
}

/** What to show for a push event's data (JSON text); anything unreadable still shows a plain notice. */
function notificationOf(data) {
	let message = {};
	try {
		message = data ? data.json() : {};
	} catch {
		message = {};
	}
	if (message === null || typeof message !== "object") message = {};
	return {
		title: clipText(message.title, 150) || "neod",
		options: {
			body: clipText(message.body, 300),
			tag: clipText(message.tag, 100) || undefined,
			// A second reminder of the same to-do takes the first one's place, and is heard like it.
			renotify: clipText(message.tag, 100).startsWith("notes.reminder:")
				? true
				: undefined,
			icon: "/icons/icon-192.png",
			data: { href: safeTarget(message.href, self.location.origin) },
		},
	};
}

function onPush(event) {
	const { title, options } = notificationOf(event.data);
	event.waitUntil(self.registration.showNotification(title, options));
}

/** Focuses a window of the panel on the target, or opens one. */
async function openTarget(path) {
	const url = new URL(path, self.location.origin).href;
	const windows = await self.clients.matchAll({
		type: "window",
		includeUncontrolled: true,
	});
	// A browser that waits is answered in a popup over whatever is open: the open windows are told, none is loaded again.
	const approve = /^\/\?approve=([A-Za-z0-9-]{1,64})$/.exec(path);
	if (approve) {
		const own = windows.filter(
			(client) => new URL(client.url).origin === self.location.origin,
		);
		for (const client of own)
			client.postMessage?.({ type: "neod:approve", id: approve[1] });
		if (own.length > 0) {
			try {
				await own[0].focus();
				return;
			} catch {
				// a window that cannot be focused: open one below
			}
		}
		await self.clients.openWindow(url);
		return;
	}
	for (const client of windows) {
		if (new URL(client.url).origin !== self.location.origin) continue;
		try {
			const focused = "focus" in client ? await client.focus() : client;
			if (focused && "navigate" in focused) await focused.navigate(url);
			return;
		} catch {
			// a window that cannot be driven: open a new one below
		}
	}
	await self.clients.openWindow(url);
}

function onNotificationClick(event) {
	event.notification.close();
	const data = event.notification.data;
	const path = safeTarget(data ? data.href : undefined, self.location.origin);
	event.waitUntil(openTarget(path));
}

self.addEventListener("push", (event) => onPush(event));
self.addEventListener("notificationclick", (event) =>
	onNotificationClick(event),
);
