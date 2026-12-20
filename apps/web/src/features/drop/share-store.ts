// The page side of what the service worker (public/sw.js) keeps for the share target: one entry per share, under a random key, in the
// IndexedDB database "neo-share", store "shares". Files stay Blobs, so nothing is read into memory until it is uploaded.

export interface SharedEntry {
	at: number;
	title: string;
	text: string;
	url: string;
	files: { name: string; type: string; blob: Blob }[];
}

const DB_NAME = "neo-share";
const STORE = "shares";
/** An entry nobody took within a day is forgotten (the share was abandoned, e.g. the sign-in never happened). */
const MAX_AGE_MS = 24 * 3_600_000;

function openDb(): Promise<IDBDatabase> {
	return new Promise((resolve, reject) => {
		const request = indexedDB.open(DB_NAME, 1);
		request.onupgradeneeded = () => request.result.createObjectStore(STORE);
		request.onsuccess = () => resolve(request.result);
		request.onerror = () => reject(request.error);
	});
}

async function withStore<T>(
	mode: IDBTransactionMode,
	run: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
	const db = await openDb();
	try {
		return await new Promise<T>((resolve, reject) => {
			const tx = db.transaction(STORE, mode);
			const request = run(tx.objectStore(STORE));
			tx.oncomplete = () => resolve(request.result);
			tx.onerror = () => reject(tx.error);
			tx.onabort = () => reject(tx.error);
		});
	} finally {
		db.close();
	}
}

export async function readShare(key: string): Promise<SharedEntry | undefined> {
	return (await withStore("readonly", (s) => s.get(key))) as
		| SharedEntry
		| undefined;
}

export async function deleteShare(key: string): Promise<void> {
	await withStore("readwrite", (s) => s.delete(key));
}

/** Drops the entries older than a day. */
export async function purgeOldShares(now = Date.now()): Promise<void> {
	const db = await openDb();
	try {
		await new Promise<void>((resolve, reject) => {
			const tx = db.transaction(STORE, "readwrite");
			const cursor = tx.objectStore(STORE).openCursor();
			cursor.onsuccess = () => {
				const at = cursor.result;
				if (!at) return;
				if (now - ((at.value as SharedEntry).at ?? 0) > MAX_AGE_MS) at.delete();
				at.continue();
			};
			tx.oncomplete = () => resolve();
			tx.onerror = () => reject(tx.error);
			tx.onabort = () => reject(tx.error);
		});
	} finally {
		db.close();
	}
}
