import { createHash } from "node:crypto";
import {
	type CatalogKey,
	DESKTOP_ICON,
	type GatewayRoute,
	NeoError,
	STACK_ICON,
	type StackIconRef,
} from "@neo/shared";
import { eq } from "drizzle-orm";
import {
	type Fetched,
	FetchFailed,
	type GetDeps,
	guardedGet,
	IMAGE_TYPES,
	sniffImage,
} from "../catalog/readme/fetch.js";
import type { CatalogService } from "../catalog/service.js";
import type { Db } from "../db/open.js";
import { stackIcon } from "../db/schema.js";
import {
	ICON_MIME,
	type IconKind,
	inspectIcon,
} from "../desktop/icon-image.js";
import type { DesktopIcons } from "../desktop/icons.js";
import type { StackService } from "../stacks/service.js";

// The icon of a stack in the Docker app. The server picks one: the owner's own picture (a table of its own), else the
// App Store icon of the app the stack was installed from, else the icon of its web page. An owner's picture is bytes
// from outside, uploaded or fetched from an address: it is judged by `inspectIcon` before it is stored, and served with
// the type that was read from the bytes.

const sha256 = (value: Buffer | string) =>
	createHash("sha256").update(value).digest("hex");
const version = (hash: string) => hash.slice(0, 12);

/** A picture another part of neo has for a stack. `version` changes when the picture may have. */
export interface IconSource {
	version: string;
	load(): Promise<{ bytes: Buffer; mime: string } | null>;
}

export interface StackIconsDeps {
	db: Db;
	clock: () => number;
	store?: (stackId: string) => IconSource | null;
	web?: (stackId: string) => IconSource | null;
	/** The test seam of the fetch from an address. */
	fetch?: GetDeps;
}

export class StackIcons {
	constructor(private readonly d: StackIconsDeps) {}

	/** The stack's one icon, without reading any picture. */
	pick(stackId: string): StackIconRef | null {
		const own = this.d.db
			.select({ hash: stackIcon.hash })
			.from(stackIcon)
			.where(eq(stackIcon.stackId, stackId))
			.get();
		const ref = (kind: StackIconRef["kind"], v: string): StackIconRef => ({
			kind,
			url: `${STACK_ICON.PATH}/${stackId}/${kind}?v=${v}`,
		});
		if (own) return ref("own", version(own.hash));
		const store = this.d.store?.(stackId);
		if (store) return ref("store", store.version);
		const web = this.d.web?.(stackId);
		return web ? ref("web", web.version) : null;
	}

	/** The picture of exactly this kind; another kind is never answered instead. */
	async load(
		stackId: string,
		kind: StackIconRef["kind"],
	): Promise<{ bytes: Buffer; mime: string; etag: string } | null> {
		if (kind === "own") {
			const row = this.d.db
				.select()
				.from(stackIcon)
				.where(eq(stackIcon.stackId, stackId))
				.get();
			return row
				? {
						bytes: row.bytes,
						mime: ICON_MIME[row.kind as IconKind],
						etag: row.hash,
					}
				: null;
		}
		const source = (kind === "store" ? this.d.store : this.d.web)?.(stackId);
		const found = await source?.load();
		return found ? { ...found, etag: sha256(found.bytes) } : null;
	}

	/** An upload is a PNG (the browser scales and re-encodes it). */
	setUpload(stackId: string, png: Buffer): void {
		const seen = inspectIcon(png);
		if (!seen.ok) throw new NeoError("INVALID", seen.reason);
		if (seen.kind !== "png")
			throw new NeoError("INVALID", "Only a PNG picture can be uploaded");
		this.keep(stackId, png, seen.kind);
	}

	/**
	 * Fetches the picture once. `guardedGet` takes https on port 443 with a host name, refuses a name that leads to a
	 * private, loopback or link-local address, and judges every redirect again. Raster types only, so never SVG.
	 */
	async setFromAddress(stackId: string, address: string): Promise<void> {
		let url: URL;
		try {
			url = new URL(address);
		} catch {
			throw new NeoError("INVALID", "That is not an address");
		}
		let got: Fetched;
		try {
			got = await guardedGet(
				url,
				{
					allowHost: () => true,
					maxBytes: DESKTOP_ICON.MAX_BYTES,
					allowType: (t) => IMAGE_TYPES.has(t),
					accept: "image/png,image/jpeg,image/gif,image/webp",
				},
				this.d.fetch ?? {},
			);
		} catch (error) {
			if (!(error instanceof FetchFailed)) throw error;
			throw new NeoError(
				error.kind === "failed" ? "UNAVAILABLE" : "INVALID",
				error.message,
			);
		}
		const seen = inspectIcon(got.bytes);
		if (!seen.ok) throw new NeoError("INVALID", seen.reason);
		if (ICON_MIME[seen.kind] !== got.type)
			throw new NeoError(
				"INVALID",
				"The picture is not the type its server said",
			);
		this.keep(stackId, got.bytes, seen.kind);
	}

	private keep(stackId: string, bytes: Buffer, kind: IconKind): void {
		const row = {
			bytes,
			kind,
			hash: sha256(bytes),
			updatedAt: this.d.clock(),
		};
		this.d.db
			.insert(stackIcon)
			.values({ stackId, ...row })
			.onConflictDoUpdate({ target: stackIcon.stackId, set: row })
			.run();
	}

	/** The owner's picture goes; the next source wins again. */
	remove(stackId: string): void {
		this.d.db.delete(stackIcon).where(eq(stackIcon.stackId, stackId)).run();
	}

	/** A deleted stack's picture goes with it. */
	forget(stackId: string): void {
		this.remove(stackId);
	}
}

/** The App Store icon of the app a stack was installed from. */
export function storeIconSource(
	catalog: () => CatalogService | undefined,
): (stackId: string) => IconSource | null {
	return (stackId) => {
		const service = catalog();
		const key = service?.origin(stackId)?.key;
		if (!service || !key) return null;
		let path: string | null;
		try {
			path = service.get(key as CatalogKey).icon;
		} catch {
			return null;
		}
		if (!path) return null;
		const icon = path;
		return {
			version: version(sha256(icon)),
			load: async () => {
				const bytes = await service.icon(icon);
				const type = bytes && sniffImage(bytes)?.type;
				return bytes && type ? { bytes, mime: type } : null;
			},
		};
	};
}

/** The icon of the stack's web page: of its first internal name by host name, as the desktop found it. */
export function webIconSource(d: {
	routes: () => GatewayRoute[];
	icons: () => DesktopIcons | undefined;
}): (stackId: string) => IconSource | null {
	return (stackId) => {
		const icons = d.icons();
		if (!icons) return null;
		// every internal name has the same suffix, so the order of the labels is the order of the host names
		const [route] = d
			.routes()
			.filter((r) => r.owner.kind === "stack" && r.owner.id === stackId)
			.sort((a, b) => a.label.localeCompare(b.label));
		if (!route) return null;
		// `peek` starts a search by itself when nothing is known yet
		const url = icons.peek(route).url;
		if (typeof url !== "string") return null;
		return {
			version: new URLSearchParams(url.split("?")[1]).get("v") ?? "",
			load: async () => {
				const icon = await icons.get(route.id);
				return icon ? { bytes: icon.bytes, mime: icon.mime } : null;
			},
		};
	};
}

/** Every stack of the service answers with its picture, and a deleted stack's own picture goes with it. */
export function wireStackIcons(stacks: StackService, icons: StackIcons): void {
	stacks.iconOf = (row) => icons.pick(row.id);
	stacks.onDeleted((row) => icons.forget(row.id));
}
