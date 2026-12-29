import { createHash, randomBytes } from "node:crypto";
import { posix } from "node:path";
import {
	DROP_ENDED_KEEP_DAYS,
	type DropFreezeStatus,
	type DropItemKind,
	type DropLinkAheadInput,
	type DropLinkBundleInput,
	type DropLinkCreated,
	type DropLinkCreateInput,
	DropLinkUpdateInput,
	type DropLinkView,
	type DropOrigin,
	type DropSettings,
	FOLDER_MAX_FILES,
	LinkExpiryDays,
	LinkPassword,
	NeoError,
	shownName,
} from "@neo/shared";
import { and, desc, eq, gt, isNull, sql } from "drizzle-orm";
import { hashPassword, verifyPassword } from "../auth/password.js";
import { RateLimiter } from "../auth/ratelimit.js";
import type { Db } from "../db/open.js";
import {
	dropCopySource,
	dropItem,
	dropLink,
	dropLinkStat,
	dropUpload,
} from "../db/schema.js";
import type { ArchiveDownload, Download } from "../files/service.js";
import { DropAddresses } from "./addresses.js";
import { DropError } from "./errors.js";
import type { DropEvents } from "./events.js";
import { limitKeyOf } from "./internal-protocol.js";
import { type DropItems, heldAfter, type ItemFile } from "./items.js";
import {
	normaliseName,
	SEGMENT_MAX_BYTES,
	SEGMENTS_MAX,
	sanitiseName,
} from "./names.js";
import { type DropUploads, OWNER_UPLOADS } from "./uploads.js";
import { liveItem } from "./view.js";

const DAY_MS = 24 * 60 * 60 * 1000;
/** A copy of at most this many bytes is made inside the call; a bigger one goes on in the background and the page asks. */
export const FREEZE_INLINE_BYTES = 100 * 1024 * 1024;
/** A frozen copy younger than this is never removed: its link is about to be made. */
const FROZEN_GRACE_MS = 10 * 60 * 1000;
/** A link's count of looks is written at most this often. */
const LOOKS_WRITE_MS = 60 * 1000;
/** Open pages are told of new counts at most this often. */
const TELL_EVERY_MS = 3000;
/** How long the result of a copy in the background can be asked for. */
const FREEZE_KEEP_MS = 15 * 60 * 1000;
/** Copies from Files that may run at once. */
const FREEZE_MAX_RUNNING = 2;
/** A link whose `itemId` begins with this waits for the upload named after it (no item's id has a colon). */
const AHEAD = "upload:";
const aheadOf = (itemId: string | null): string | undefined =>
	itemId?.startsWith(AHEAD) ? itemId.slice(AHEAD.length) : undefined;
/** What the item of a link reads as once the upload it waited for stopped: the link is over, and says why. */
const STOPPED = "stopped:";
/** A link made ahead ends when its upload has kept no byte for this long. */
const AHEAD_IDLE_MS = 15 * 60 * 1000;
const TOO_MANY_COPIES =
	"Two copies for links are still running; wait for one to finish";
/** The uploads of a frozen copy are these owner's, apart from the panel's own open uploads. */
export const FREEZE_OWNER = "owner:freeze";
/** The owner of the uploads a guest makes through an upload-only link (the rows that hold the link's room). */
export const linkUploadOwner = (linkId: string): string => `link:${linkId}`;

type LinkRow = typeof dropLink.$inferSelect;

/** A token: 128 random bits as base64url, and the SHA-256 hex of it (the only thing that is stored). */
export function newToken(): { token: string; hash: string } {
	const token = randomBytes(16).toString("base64url");
	return { token, hash: hashToken(token) };
}

export const hashToken = (token: string): string =>
	createHash("sha256").update(token).digest("hex");

/** Every failure of a lookup looks the same: unknown, expired, revoked, a deleted item, a blocked address. */
export type ResolveResult =
	| { ok: false }
	| { ok: "password"; wrong?: true }
	/** `password`: the stored form of the one that was checked, or null. It is what a grant is tied to; it goes nowhere. */
	| { ok: true; link: DropLinkView; password: string | null };

/** What a share from Files needs of the file service (the host's or a machine's). */
export interface FreezeSource {
	stat(path: string): Promise<{ type: string; size: number }>;
	download(path: string): Promise<Download>;
	archivePlan(input: { dir: string; names: string[] }): Promise<{
		name: string;
		size: number;
		skipped: {
			links: number;
			special: number;
			mounts: number;
			unreadable: number;
		};
	}>;
	archive(input: { dir: string; names: string[] }): Promise<ArchiveDownload>;
}

export interface DropLinksDeps {
	db: Db;
	items: DropItems;
	uploads: DropUploads;
	settings: () => DropSettings;
	clock: () => number;
	/** The password tries per address, over all links: 5 in 15 minutes. */
	limiter?: RateLimiter;
	/** The password tries per address and link: 5 in 15 minutes. */
	linkLimiter?: RateLimiter;
	/** A copy of up to this many bytes is made inside the call (default 100 MB). */
	inlineBytes?: number;
	/** Told after a link was made, changed, ended or used. */
	events?: DropEvents;
	/** Where the addresses of open links are kept sealed; without it none can be shown again. */
	addresses?: DropAddresses;
	/** Told after each whole download of a link, with the name the list shows. Nothing waits for it. */
	onDownloaded?: (link: { id: string; title: string }) => void;
	log?: (message: string, detail?: Record<string, unknown>) => void;
}

interface FreezeJob {
	id: string;
	state: "running" | "done" | "failed";
	copiedBytes: number;
	totalBytes: number;
	created?: DropLinkCreated;
	error?: string;
	/** The items that were taken back while the copy was made. */
	gone?: string[];
	at: number;
}

/** A copy whose items were taken back while it was made: it is not to be handed out. */
class TakenBack extends NeoError {
	constructor(
		names: string[],
		readonly gone: string[],
	) {
		const quoted = names.map((name) => `"${name}"`).join(", ");
		super(
			"CONFLICT",
			`${quoted} ${names.length === 1 ? "was" : "were"} taken back while the copy was made. No link was made.`,
		);
	}
}

const neutral = { ok: false } as const;

/** The public links of Drop: download links to an item, upload-only links, their passwords, and the frozen copies "Share link" makes. */
export class DropLinks {
	private readonly limiter: RateLimiter;
	private readonly linkLimiter: RateLimiter;
	private readonly jobs = new Map<string, FreezeJob>();
	private readonly addresses: DropAddresses;
	/** Looks at a link not yet written to its row. */
	private readonly looks = new Map<string, { n: number; at: number }>();
	private toldAt = 0;
	private teller: ReturnType<typeof setTimeout> | undefined;

	constructor(private readonly deps: DropLinksDeps) {
		this.limiter = deps.limiter ?? new RateLimiter(5, 15 * 60 * 1000);
		this.linkLimiter = deps.linkLimiter ?? new RateLimiter(5, 15 * 60 * 1000);
		this.addresses = deps.addresses ?? new DropAddresses(undefined);
		deps.events?.on("upload.committed", (uploadId, itemId) =>
			this.arrived(uploadId, itemId),
		);
	}

	/** The links that waited for an upload hand out its item from now on. */
	private arrived(uploadId: string, itemId: string): void {
		const { changes } = this.deps.db
			.update(dropLink)
			.set({ itemId })
			.where(eq(dropLink.itemId, `${AHEAD}${uploadId}`))
			.run();
		if (changes > 0) this.changed();
	}

	/**
	 * A link that waits for an upload, brought up to date: the item when the upload is done, ended when the upload was given
	 * up or has not moved for 15 minutes. Any other link is as it is.
	 */
	private settle(row: LinkRow): LinkRow {
		const uploadId = aheadOf(row.itemId);
		if (uploadId === undefined || row.revokedAt !== null) return row;
		const upload = this.deps.db
			.select()
			.from(dropUpload)
			.where(eq(dropUpload.id, uploadId))
			.get();
		const open = upload !== undefined && upload.committedAt === null;
		if (
			open &&
			!this.deps.uploads.stalled(upload.id, upload.createdAt, AHEAD_IDLE_MS)
		) {
			return row;
		}
		const itemId = open ? null : (upload?.itemId ?? null);
		const over = { revokedAt: this.deps.clock() };
		const next =
			itemId !== null && liveItem(this.deps.db, itemId)
				? { itemId }
				: // an upload that is committed had its file: that one was removed, which is not a stopped upload
					upload && !open
					? over
					: { ...over, itemId: `${STOPPED}${uploadId}` };
		this.deps.db
			.update(dropLink)
			.set(next)
			.where(eq(dropLink.id, row.id))
			.run();
		if ("revokedAt" in next) this.addresses.forget("link", row.id);
		// whoever's look brought this up, the owner's open pages show it
		this.changed();
		return { ...row, ...next };
	}

	/**
	 * A download link for a file the owner is still uploading. It can be copied at once, says to whoever opens it that the
	 * file is not there yet, and is the file's link when the upload is done. Only the owner's own uploads have one.
	 */
	async ahead(input: DropLinkAheadInput): Promise<DropLinkCreated> {
		const { uploadId, ...rest } = input;
		const options = checkedOptions({ kind: "download", ...rest });
		const passwordHash =
			options.password === undefined
				? null
				: await hashPassword(options.password);
		const upload = this.deps.db
			.select()
			.from(dropUpload)
			.where(eq(dropUpload.id, uploadId))
			.get();
		if (!upload || upload.owner !== OWNER_UPLOADS) {
			throw new DropError("not-found", "No such upload");
		}
		if (upload.committedAt !== null && upload.itemId !== null) {
			return this.insert(
				{ kind: "download", itemId: upload.itemId },
				options,
				passwordHash,
			);
		}
		return this.insert(
			{ kind: "ahead", uploadId, title: upload.name },
			options,
			passwordHash,
		);
	}

	/**
	 * Counts a password try of `ip` on link `linkId`, before the password is checked and in one synchronous step: requests that
	 * run at once cannot all pass a check and count afterwards. Two counters, both over 15 minutes: one for the address over all
	 * links, one for the address and this link; a try is counted in both or in neither. Returns `null` when the address (or the
	 * address on this link) has no tries left (nothing was counted), else whether this try used the last one.
	 */
	private takeTry(
		ip: string,
		linkId: string,
		now: number,
	): { last: boolean } | null {
		const total = this.limiter.take(ip, now);
		if (total === 0) return null;
		const onLink = this.linkLimiter.take(`${ip}|${linkId}`, now);
		if (onLink === 0) {
			this.limiter.refund(ip);
			return null;
		}
		return {
			last: total >= this.limiter.max || onLink >= this.linkLimiter.max,
		};
	}

	/** A right password is not a failed try: takes back the one try it counted, and nothing of any other try or link. */
	private refundTry(ip: string, linkId: string): void {
		this.limiter.refund(ip);
		this.linkLimiter.refund(`${ip}|${linkId}`);
	}

	/** The address of a link: `https://<hostname>/l/<token>`. */
	urlOf(token: string): string {
		const host = this.deps.settings().publicHostname;
		if (!host) throw hostnameMissing();
		return `https://${host}/l/${token}`;
	}

	/**
	 * Makes a link. The token is in the answer (in the address) and nowhere else: the row keeps its hash. A download link is for an
	 * item of the history (a file, a folder or an image); an upload-only link for a title and a size cap.
	 */
	async create(input: DropLinkCreateInput): Promise<DropLinkCreated> {
		const options = checkedOptions(input);
		const passwordHash =
			options.password === undefined
				? null
				: await hashPassword(options.password);
		return this.insert(input, options, passwordHash);
	}

	private insert(
		input:
			| DropLinkCreateInput
			| { kind: "ahead"; uploadId: string; title: string },
		options: { expiresDays?: number; capBytes?: number },
		passwordHash: string | null,
	): DropLinkCreated {
		const settings = this.deps.settings();
		if (!settings.publicHostname) throw hostnameMissing();
		let title: string;
		let itemId: string | null = null;
		if (input.kind === "download") {
			const item = liveItem(this.deps.db, input.itemId);
			if (!item) throw new DropError("not-found", "No such item");
			if (item.kind === "text" || item.relPath === null) {
				throw new DropError(
					"bad-input",
					"A text item cannot be shared by a link",
				);
			}
			itemId = item.id;
			title = item.name;
		} else if (input.kind === "ahead") {
			itemId = `${AHEAD}${input.uploadId}`;
			title = input.title;
		} else {
			title = input.title;
		}
		const now = this.deps.clock();
		const { token, hash } = newToken();
		const row: LinkRow = {
			id: newId(),
			tokenHash: hash,
			kind: input.kind === "upload" ? "upload" : "download",
			itemId,
			title,
			passwordHash,
			expiresAt:
				now + (options.expiresDays ?? settings.defaultExpiryDays) * DAY_MS,
			capBytes:
				input.kind === "upload"
					? (options.capBytes ?? settings.defaultCapBytes)
					: null,
			usedBytes: 0,
			uses: 0,
			lastUsedAt: null,
			revokedAt: null,
			createdAt: now,
		};
		this.deps.db.transaction(() => {
			this.deps.db.insert(dropLink).values(row).run();
			this.addresses.keep("link", row.id, token);
		});
		this.changed();
		return { link: this.view(row), url: this.urlOf(token) };
	}

	list(): DropLinkView[] {
		return this.deps.db
			.select()
			.from(dropLink)
			.orderBy(desc(dropLink.createdAt), desc(dropLink.id))
			.all()
			.map((row) => this.view(this.settle(row)));
	}

	get(id: string): DropLinkView | undefined {
		const row = this.rowOf(id);
		return row ? this.view(row) : undefined;
	}

	/** Revokes a link at once. A frozen copy that only this link needed goes with it. Revoking again changes nothing. */
	async revoke(id: string): Promise<DropLinkView> {
		const row = this.rowOf(id);
		if (!row) throw new DropError("not-found", "No such link");
		if (row.revokedAt === null) {
			const now = this.deps.clock();
			this.deps.db
				.update(dropLink)
				.set({ revokedAt: now })
				.where(eq(dropLink.id, id))
				.run();
			row.revokedAt = now;
			this.addresses.forget("link", id);
			this.forgetJobsOf(id);
			this.holdEnded(now, id);
			if (row.itemId) await this.removeFrozenIfUnused(row.itemId);
			this.changed();
		}
		return this.view(row);
	}

	/** Changes an open link. Its address stays. */
	async update(input: DropLinkUpdateInput): Promise<DropLinkView> {
		const parsed = DropLinkUpdateInput.safeParse(input);
		if (!parsed.success) throw new DropError("bad-input", changeError(input));
		const { id, title, expiresDays, password, capBytes } = parsed.data;
		const passwordHash =
			typeof password === "string" ? await hashPassword(password) : password;
		// Read after the (slow) hashing: a link taken back meanwhile stays taken back.
		const row = this.rowOf(id);
		if (!row || !this.isOpen(row)) {
			throw new DropError("not-found", "No such link");
		}
		if (capBytes !== undefined && row.kind !== "upload") {
			throw new DropError(
				"bad-input",
				"Only an upload-only link has a size limit",
			);
		}
		const next: LinkRow = {
			...row,
			...(title !== undefined ? { title } : {}),
			...(expiresDays !== undefined
				? { expiresAt: this.deps.clock() + expiresDays * DAY_MS }
				: {}),
			...(passwordHash !== undefined ? { passwordHash } : {}),
			...(capBytes !== undefined ? { capBytes } : {}),
		};
		this.deps.db.update(dropLink).set(next).where(eq(dropLink.id, id)).run();
		if (next.passwordHash !== row.passwordHash) {
			await this.deps.uploads.abortAll(linkUploadOwner(id));
		}
		this.changed();
		return this.view(next);
	}

	/** What a grant is tied to: the stored form of the password, which changes with every new one. */
	passwordOf(id: string): string | null {
		return this.rowOf(id)?.passwordHash ?? null;
	}

	/** The address of a link that is still open, for the owner who asks for it again. */
	address(id: string): { url: string } {
		const row = this.rowOf(id);
		if (!row || !this.isOpen(row)) {
			throw new DropError("not-found", "No such link");
		}
		const token = this.addresses.token("link", id, row.tokenHash);
		if (!token) {
			throw new DropError(
				"not-found",
				"neod cannot show the address of this link",
			);
		}
		return { url: this.urlOf(token) };
	}

	/** Takes an ended link out of the list, with its count. What was sent through it stays the owner's. */
	forget(id: string): void {
		const row = this.rowOf(id);
		if (!row) throw new DropError("not-found", "No such link");
		if (this.isOpen(row)) {
			throw new DropError("bad-input", "That link is still open");
		}
		// The clean-up may not have come by since the link ran out: what came through it is given its date first.
		this.holdEnded(this.deps.clock(), id);
		this.remove(id);
		this.changed();
	}

	/**
	 * What guests sent through a link stays for 7 days after the link ended (taken back or run out), then goes like any
	 * guest item. Gives the items that were still there when their link ended that date; of one link, or of all.
	 */
	holdEnded(now: number, linkId?: string): void {
		const end = sql<number>`min(coalesce(${dropLink.revokedAt}, ${dropLink.expiresAt}), ${dropLink.expiresAt})`;
		const short = this.deps.db
			.select({ id: dropItem.id, end })
			.from(dropItem)
			.innerJoin(dropLink, eq(dropLink.id, dropItem.originLinkId))
			.where(
				and(
					heldAfter(end),
					linkId === undefined ? undefined : eq(dropLink.id, linkId),
					sql`(${dropLink.revokedAt} is not null or ${dropLink.expiresAt} <= ${now})`,
				),
			)
			.all();
		this.deps.items.hold(short);
	}

	/** Forgets the links that ended 30 days ago or longer. Returns how many went. */
	forgetEnded(now: number): number {
		const before = now - DROP_ENDED_KEEP_DAYS * DAY_MS;
		const old = this.deps.db
			.select({ id: dropLink.id })
			.from(dropLink)
			.where(
				sql`min(coalesce(${dropLink.revokedAt}, ${dropLink.expiresAt}), ${dropLink.expiresAt}) <= ${before}`,
			)
			.all();
		for (const { id } of old) this.remove(id);
		if (old.length > 0) this.changed();
		return old.length;
	}

	private remove(id: string): void {
		this.looks.delete(id);
		this.addresses.forget("link", id);
		this.forgetJobsOf(id);
		this.deps.db.delete(dropLinkStat).where(eq(dropLinkStat.linkId, id)).run();
		this.deps.db.delete(dropLink).where(eq(dropLink.id, id)).run();
	}

	/** Removes the kept addresses of links that are no longer open. */
	sweepAddresses(): number {
		return this.addresses.sweep("link", (id) => {
			const row = this.rowOf(id);
			return row !== undefined && this.isOpen(row);
		});
	}

	private isOpen(row: LinkRow): boolean {
		return row.revokedAt === null && row.expiresAt > this.deps.clock();
	}

	/**
	 * The whole file (or zip) of a link has left neo. Called when the answer is already sent, outside any request: it throws
	 * nothing, and a count that cannot be written is dropped.
	 */
	downloaded(id: string): void {
		try {
			const row = this.rowOf(id);
			if (!row) return;
			const now = this.deps.clock();
			this.deps.db
				.insert(dropLinkStat)
				.values({ linkId: id, downloads: 1, lastDownloadAt: now })
				.onConflictDoUpdate({
					target: dropLinkStat.linkId,
					set: {
						downloads: sql`${dropLinkStat.downloads} + 1`,
						lastDownloadAt: now,
					},
				})
				.run();
			this.tellCounts();
			this.deps.onDownloaded?.({
				id,
				title: shownName(row.title || "A file"),
			});
		} catch (error) {
			this.deps.log?.("drop: a download could not be counted", {
				code: (error as { code?: string }).code ?? "unknown",
			});
		}
	}

	private changed(): void {
		this.deps.events?.emit("links");
	}

	/**
	 * The lookup of the public service. Unknown, expired and revoked links, a link whose item is gone, and an address that failed
	 * the password five times in 15 minutes all give the same `{ ok: false }`. A link with a password answers `{ ok: "password" }`
	 * until the right one comes (with `wrong` after a wrong one). A success counts a use.
	 */
	async resolve(
		token: string,
		password: string | undefined,
		ip: string,
	): Promise<ResolveResult> {
		const found =
			typeof token === "string" && token.length > 0 && token.length <= 200
				? this.deps.db
						.select()
						.from(dropLink)
						.where(eq(dropLink.tokenHash, hashToken(token)))
						.get()
				: undefined;
		const row = found && this.settle(found);
		const now = this.deps.clock();
		if (!row || row.revokedAt !== null || row.expiresAt <= now) return neutral;
		if (row.kind === "download" && aheadOf(row.itemId) === undefined) {
			const item = row.itemId ? liveItem(this.deps.db, row.itemId) : undefined;
			if (!item) return neutral;
		}
		if (row.passwordHash !== null) {
			// An IPv6 guest has a whole /64 to choose from: the limits count the /64.
			const who = limitKeyOf(ip);
			if (
				this.limiter.blocked(who, now) ||
				this.linkLimiter.blocked(`${who}|${row.id}`, now)
			) {
				return neutral;
			}
			if (password === undefined || password === "") return { ok: "password" };
			// The try is counted BEFORE the (slow, asynchronous) check, so tries that run at once cannot all pass.
			const attempt = this.takeTry(who, row.id, now);
			if (!attempt) return neutral;
			if (!(await verifyPassword(row.passwordHash, password))) {
				this.deps.log?.("drop: a wrong link password", { linkId: row.id });
				return attempt.last ? neutral : { ok: "password", wrong: true };
			}
			this.refundTry(who, row.id);
		}
		// a look at a file that is not there yet is not one: nothing could be taken
		if (aheadOf(row.itemId) === undefined) this.noteLook(row, now);
		return {
			ok: true,
			link: this.view(this.rowOf(row.id) ?? row),
			password: row.passwordHash,
		};
	}

	/** A look at an open link by a guest who holds its grant: no password, no resolve. */
	looked(id: string): void {
		const row = this.rowOf(id);
		if (row && this.isOpen(row) && aheadOf(row.itemId) === undefined) {
			this.noteLook(row, this.deps.clock());
		}
	}

	/**
	 * Counts a look. The row is written at most once a minute, however often the link is opened; what is not written yet is
	 * kept in memory (a restart loses less than a minute of it) and shown with the rest.
	 */
	private noteLook(row: LinkRow, now: number): void {
		const unwritten = (this.looks.get(row.id)?.n ?? 0) + 1;
		if (row.lastUsedAt !== null && now - row.lastUsedAt < LOOKS_WRITE_MS) {
			this.looks.set(row.id, { n: unwritten, at: now });
			return;
		}
		this.looks.delete(row.id);
		this.deps.db
			.update(dropLink)
			.set({ uses: row.uses + unwritten, lastUsedAt: now })
			.where(eq(dropLink.id, row.id))
			.run();
		this.tellCounts();
	}

	/** Tells open pages of a new count, at most every three seconds: visitors set the pace of these. */
	private tellCounts(): void {
		if (this.teller) return;
		const wait = this.toldAt + TELL_EVERY_MS - this.deps.clock();
		const tell = () => {
			this.teller = undefined;
			this.toldAt = this.deps.clock();
			// `DropEvents` guards its listeners: nothing here can throw out of the timer
			this.changed();
		};
		if (wait <= 0) {
			tell();
			return;
		}
		this.teller = setTimeout(tell, Math.min(wait, TELL_EVERY_MS));
		this.teller.unref();
	}

	/**
	 * What an upload-only link has taken of its cap: the bytes of the uploads that were committed (`used_bytes`, added in the
	 * same step as the commit) plus the room its open uploads hold, read from their rows (`declared_size` of the uploads of owner
	 * `link:<id>` that are not committed). Nothing is kept in memory and nothing is given back by hand: the room goes when the
	 * row goes (abort, the stale sweep) and stays when the upload stays open (a failed commit that can be asked again, a restart of neo).
	 */
	private takenBytes(row: LinkRow): number {
		if (row.kind !== "upload") return row.usedBytes;
		const open = this.deps.db
			.select({
				n: sql<number>`coalesce(sum(${dropUpload.declaredSize}), 0)`,
			})
			.from(dropUpload)
			.where(
				and(
					eq(dropUpload.owner, linkUploadOwner(row.id)),
					isNull(dropUpload.committedAt),
				),
			)
			.get();
		return row.usedBytes + (open?.n ?? 0);
	}

	/**
	 * Whether an upload-only link has room for `bytes` more. The socket API asks it inside `DropUploads.begin`, in the step that
	 * inserts the upload's row (no `await` between), so parallel begins cannot all see the same room.
	 */
	hasRoom(id: string, bytes: number): boolean {
		const row = this.rowOf(id);
		if (row?.kind !== "upload") return false;
		const cap = row.capBytes ?? this.deps.settings().defaultCapBytes;
		return this.takenBytes(row) + bytes <= cap;
	}

	// ---------------------------------------------------------------------------------------------------------------------
	// Share link from Files

	/**
	 * "Share link" in the Files app: a file (or a folder, as a zip) of the host or of a machine is copied into Drop as a frozen
	 * copy (not in the history), and a download link is made for it. A link never points at a live path. Links, folders that hold
	 * links and everything else that is not a file or folder are refused; what a folder's zip leaves out (links, special files) is
	 * counted in `skipped`. A copy of up to 100 MB finishes in the call; a bigger one goes on in the background (`freezeStatus`).
	 */
	async shareFromFiles(
		source: FreezeSource,
		path: string,
		options: { expiresDays?: number; password?: string; capBytes?: number },
		origin: DropOrigin,
		onCreated?: (created: DropLinkCreated, detail: { skipped: number }) => void,
	): Promise<FreezeStarted> {
		if (!this.deps.settings().publicHostname) throw hostnameMissing();
		this.forgetOldJobs();
		if (
			[...this.jobs.values()].filter((j) => j.state === "running").length >=
			FREEZE_MAX_RUNNING
		) {
			throw new NeoError("CONFLICT", TOO_MANY_COPIES);
		}
		const clean = checkedOptions({ kind: "download", ...options });
		const passwordHash =
			clean.password === undefined ? null : await hashPassword(clean.password);
		const info = await source.stat(path);
		const isDir = info.type === "dir";
		if (info.type !== "file" && !isDir) {
			throw new DropError("bad-input", "Only files and folders can be shared");
		}
		const parent = posix.dirname(path);
		const base = posix.basename(path);
		if (isDir && base === "") {
			throw new DropError(
				"bad-input",
				"Share a folder, not the root of the file system",
			);
		}
		let size = info.size;
		let skipped = 0;
		let name = base;
		if (isDir) {
			const plan = await source.archivePlan({ dir: parent, names: [base] });
			size = plan.size;
			name = plan.name;
			skipped =
				plan.skipped.links +
				plan.skipped.special +
				plan.skipped.mounts +
				plan.skipped.unreadable;
		}
		const itemName = normaliseName(sanitiseName(name));
		return this.copyForLink(
			{
				name: itemName,
				kind: "file",
				size,
				files: [
					{
						path: itemName,
						size,
						open: () => openSource(source, path, parent, base, isDir),
					},
				],
				origin,
			},
			clean,
			passwordHash,
			skipped,
			onCreated && ((created) => onCreated(created, { skipped })),
		);
	}

	/**
	 * One link for several items: they are copied into one folder that no list shows, and a download link is made for that.
	 * The copy goes with its link. Taken are the owner's items and the guests' items the owner kept; a text, a copy made for
	 * another link and anything unknown are refused, and then nothing is made. Room is checked before a byte is copied.
	 */
	async bundle(
		input: DropLinkBundleInput,
		origin: DropOrigin,
		onCreated?: (created: DropLinkCreated) => void,
	): Promise<FreezeStarted> {
		if (!this.deps.settings().publicHostname) throw hostnameMissing();
		this.forgetOldJobs();
		const { itemIds, ...options } = input;
		const clean = checkedOptions({ kind: "download", ...options });
		const passwordHash =
			clean.password === undefined ? null : await hashPassword(clean.password);
		if (new Set(itemIds).size !== itemIds.length) {
			throw new DropError("bad-input", "An item is in the list twice");
		}
		const rows = itemIds.map((id) => {
			const row = liveItem(this.deps.db, id);
			if (!row || row.hidden) throw new DropError("not-found", "No such item");
			if (row.kind === "text" || row.relPath === null) {
				throw new DropError(
					"bad-input",
					"A text item cannot be shared by a link",
				);
			}
			if (row.originBy === "guest" && !row.kept) {
				throw new DropError(
					"bad-input",
					"Keep a guest's file before you share it",
				);
			}
			return row;
		});
		const names = distinctNames(rows);
		const files: ItemFile[] = [];
		for (const [i, row] of rows.entries()) {
			const own = await this.deps.items.filesOf(
				row,
				FOLDER_MAX_FILES - files.length,
			);
			for (const file of own) {
				const path = file.path ? `${names[i]}/${file.path}` : String(names[i]);
				files.push({ ...file, path });
			}
		}
		if (files.length > FOLDER_MAX_FILES) {
			throw new DropError("bad-input", "That is too many files for one link");
		}
		// the copy puts everything one folder deeper
		if (files.some((file) => file.path.split("/").length > SEGMENTS_MAX)) {
			throw new DropError(
				"bad-input",
				"A folder in this is too deep for one link",
			);
		}
		const size = files.reduce((sum, file) => sum + file.size, 0);
		await this.deps.uploads.assertFits(size);
		const first = Array.from(String(names[0])).slice(0, 60).join("");
		return this.copyForLink(
			{
				name: normaliseName(
					sanitiseName(`${first} and ${rows.length - 1} more`),
				),
				kind: "folder",
				size,
				files,
				origin,
				sources: itemIds,
			},
			clean,
			passwordHash,
			0,
			onCreated,
		);
	}

	/**
	 * Copies `files` into Drop as an item that no list shows and makes the download link for it. A copy of up to 100 MB is
	 * made inside the call; a bigger one goes on in the background (`freezeStatus`).
	 */
	private async copyForLink(
		copy: {
			name: string;
			kind: "file" | "folder";
			size: number;
			files: ItemFile[];
			origin: DropOrigin;
			/** The items this is a copy of, where they are items of Drop. */
			sources?: string[];
		},
		options: { expiresDays?: number; password?: string },
		passwordHash: string | null,
		skipped: number,
		onCreated?: (created: DropLinkCreated) => void,
	): Promise<FreezeStarted> {
		const { size } = copy;
		const running = [...this.jobs.values()].filter(
			(j) => j.state === "running",
		);
		if (running.length >= FREEZE_MAX_RUNNING) {
			throw new NeoError("CONFLICT", TOO_MANY_COPIES);
		}
		const job: FreezeJob = {
			id: newId(),
			state: "running",
			copiedBytes: 0,
			totalBytes: size,
			at: this.deps.clock(),
		};
		this.jobs.set(job.id, job);
		const run = async (): Promise<DropLinkCreated> => {
			const item = await this.deps.uploads.ingestFiles(
				FREEZE_OWNER,
				"owner",
				copy.origin,
				{
					name: copy.name,
					kind: copy.kind,
					hidden: true,
					files: copy.files,
					onProgress: (copied) => {
						job.copiedBytes = copied;
					},
				},
			);
			try {
				// An item taken back while the copy was made must not go out with it. From here to the link's row there is
				// no `await`, so nothing can be taken back in between.
				const gone = (copy.sources ?? []).filter(
					(id) => !this.deps.items.there(id),
				);
				if (gone.length > 0) throw new TakenBack(this.namesOf(gone), gone);
				const created = this.insert(
					{ kind: "download", itemId: item.id },
					options,
					passwordHash,
				);
				for (const itemId of copy.sources ?? []) {
					this.deps.db
						.insert(dropCopySource)
						.values({ copyId: item.id, itemId })
						.run();
				}
				job.state = "done";
				job.created = created;
				job.copiedBytes = size;
				job.at = this.deps.clock();
				try {
					onCreated?.(created);
				} catch (error) {
					this.deps.log?.("drop: after a share, recording it failed", {
						name: error instanceof Error ? error.name : "unknown",
					});
				}
				return created;
			} catch (error) {
				// No link: the copy is of no use to anybody.
				await this.deps.items.remove(item.id).catch(() => {});
				throw error;
			}
		};
		const settled = run().catch((error: unknown) => {
			job.state = "failed";
			job.error =
				error instanceof NeoError
					? error.message
					: "The copy could not be made";
			if (error instanceof TakenBack) job.gone = error.gone;
			job.at = this.deps.clock();
			throw error;
		});
		if (size <= (this.deps.inlineBytes ?? FREEZE_INLINE_BYTES)) {
			try {
				const created = await settled;
				this.jobs.delete(job.id);
				return { state: "done", jobId: job.id, created, skipped };
			} catch (error) {
				// which items went is part of the answer: the rest can still be shared
				if (!(error instanceof TakenBack)) throw error;
				this.jobs.delete(job.id);
				return {
					state: "failed",
					jobId: job.id,
					error: error.message,
					gone: error.gone,
					skipped,
				};
			}
		}
		// A copy in the background: its failure is in the job, nothing rejects unhandled.
		settled.catch((error: unknown) => {
			this.deps.log?.("drop: a share from Files failed", {
				name: error instanceof Error ? error.name : "unknown",
			});
		});
		return {
			state: "running",
			jobId: job.id,
			copiedBytes: 0,
			totalBytes: size,
			skipped,
		};
	}

	/** Where a share that went on in the background is. */
	freezeStatus(jobId: string): DropFreezeStatus {
		const job = this.jobs.get(jobId);
		if (!job) throw new DropError("not-found", "No such copy");
		if (job.state === "running") {
			return {
				state: "running",
				jobId,
				copiedBytes: job.copiedBytes,
				totalBytes: job.totalBytes,
			};
		}
		if (job.state === "failed") {
			return {
				state: "failed",
				jobId,
				error: job.error ?? "The copy failed",
				...(job.gone ? { gone: job.gone } : {}),
			};
		}
		const created = job.created as DropLinkCreated;
		// The answer holds the address: it is given only while the link is open.
		const row = this.rowOf(created.link.id);
		if (!row || !this.isOpen(row)) {
			this.jobs.delete(jobId);
			throw new DropError("not-found", "No such copy");
		}
		return { state: "done", jobId, created };
	}

	private forgetJobsOf(linkId: string): void {
		for (const [id, job] of this.jobs) {
			if (job.created?.link.id === linkId) this.jobs.delete(id);
		}
	}

	private forgetOldJobs(): void {
		const now = this.deps.clock();
		for (const [id, job] of this.jobs) {
			if (job.state !== "running" && now - job.at > FREEZE_KEEP_MS) {
				this.jobs.delete(id);
			}
		}
	}

	// ---------------------------------------------------------------------------------------------------------------------
	// Clean-up

	/**
	 * Removes the frozen copies that no link needs any more: a link needs its item while it is not revoked and not expired. A copy
	 * younger than ten minutes is left (its link is about to be made), and so is a copy that a running copy is still writing.
	 * Items of the history are never touched here. Returns how many copies went.
	 */
	async sweepFrozen(): Promise<number> {
		const now = this.deps.clock();
		const frozen = this.deps.db
			.select({ id: dropItem.id, createdAt: dropItem.createdAt })
			.from(dropItem)
			.where(and(isNull(dropItem.deletedAt), eq(dropItem.hidden, true)))
			.all();
		let removed = 0;
		for (const item of frozen) {
			if (now - item.createdAt < FROZEN_GRACE_MS) continue;
			if (this.neededByLink(item.id, now)) continue;
			try {
				await this.removeCopy(item.id);
				removed++;
			} catch (error) {
				this.deps.log?.("drop: a frozen copy could not be removed", {
					name: error instanceof Error ? error.name : "unknown",
				});
			}
		}
		return removed;
	}

	private async removeFrozenIfUnused(itemId: string): Promise<void> {
		const item = liveItem(this.deps.db, itemId);
		if (!item?.hidden) return;
		if (this.neededByLink(itemId, this.deps.clock())) return;
		await this.removeCopy(itemId).catch((error: unknown) => {
			this.deps.log?.("drop: a frozen copy could not be removed", {
				name: error instanceof Error ? error.name : "unknown",
			});
		});
	}

	/** What items are called, also after they were removed. */
	private namesOf(ids: string[]): string[] {
		return ids.map(
			(id) =>
				this.deps.db
					.select({ name: dropItem.name })
					.from(dropItem)
					.where(eq(dropItem.id, id))
					.get()?.name ?? "A file",
		);
	}

	private async removeCopy(copyId: string): Promise<void> {
		await this.deps.items.remove(copyId);
		this.deps.db
			.delete(dropCopySource)
			.where(eq(dropCopySource.copyId, copyId))
			.run();
	}

	/** The open links that hand out a copy of this item: they go on when the item is removed. */
	copiesOf(itemId: string): { id: string; title: string }[] {
		return this.deps.db
			.select({
				id: dropLink.id,
				title: dropLink.title,
				name: dropItem.name,
			})
			.from(dropCopySource)
			.innerJoin(dropLink, eq(dropLink.itemId, dropCopySource.copyId))
			.innerJoin(dropItem, eq(dropItem.id, dropCopySource.copyId))
			.where(
				and(
					eq(dropCopySource.itemId, itemId),
					isNull(dropLink.revokedAt),
					gt(dropLink.expiresAt, this.deps.clock()),
				),
			)
			.all()
			.map(({ id, title, name }) => ({ id, title: shownName(title || name) }));
	}

	/** The open links that hand out this item itself. */
	linksOf(itemId: string): { id: string; title: string }[] {
		return this.deps.db
			.select({ id: dropLink.id, title: dropLink.title, name: dropItem.name })
			.from(dropLink)
			.innerJoin(dropItem, eq(dropItem.id, dropLink.itemId))
			.where(
				and(
					eq(dropLink.itemId, itemId),
					isNull(dropLink.revokedAt),
					gt(dropLink.expiresAt, this.deps.clock()),
				),
			)
			.all()
			.map(({ id, title, name }) => ({ id, title: shownName(title || name) }));
	}

	/** Whether an open link hands this item out. */
	handsOut(itemId: string): boolean {
		return this.neededByLink(itemId, this.deps.clock());
	}

	private neededByLink(itemId: string, now: number): boolean {
		return (
			this.deps.db
				.select({ id: dropLink.id })
				.from(dropLink)
				.where(
					and(
						eq(dropLink.itemId, itemId),
						isNull(dropLink.revokedAt),
						gt(dropLink.expiresAt, now),
					),
				)
				.get() !== undefined
		);
	}

	// ---------------------------------------------------------------------------------------------------------------------

	private rowOf(id: string): LinkRow | undefined {
		const row = this.deps.db
			.select()
			.from(dropLink)
			.where(eq(dropLink.id, id))
			.get();
		return row && this.settle(row);
	}

	private view(row: LinkRow): DropLinkView {
		const now = this.deps.clock();
		// the marks of a link made ahead are not ids of items
		const stopped = row.itemId?.startsWith(STOPPED) === true;
		const waited = aheadOf(row.itemId) !== undefined;
		const uploading = waited && row.revokedAt === null;
		const item = row.itemId
			? this.deps.db
					.select({
						name: dropItem.name,
						kind: dropItem.kind,
						size: dropItem.size,
						fileCount: dropItem.fileCount,
					})
					.from(dropItem)
					.where(eq(dropItem.id, row.itemId))
					.get()
			: undefined;
		const received =
			row.kind === "upload"
				? this.deps.db
						.select({ n: sql<number>`count(*)` })
						.from(dropItem)
						.where(
							and(
								eq(dropItem.originLinkId, row.id),
								isNull(dropItem.deletedAt),
							),
						)
						.get()
				: undefined;
		const stat = this.deps.db
			.select()
			.from(dropLinkStat)
			.where(eq(dropLinkStat.linkId, row.id))
			.get();
		return {
			id: row.id,
			kind: row.kind as DropLinkView["kind"],
			title: shownName(row.title),
			itemId: waited || stopped ? null : row.itemId,
			itemName: item ? shownName(item.name) : null,
			...(uploading ? { uploading } : {}),
			...(stopped ? { stopped } : {}),
			...(item
				? { itemKind: item.kind as DropItemKind, itemSize: item.size }
				: {}),
			...(item?.fileCount != null ? { itemFiles: item.fileCount } : {}),
			...(received ? { files: received.n } : {}),
			createdAt: row.createdAt,
			expiresAt: row.expiresAt,
			hasPassword: row.passwordHash !== null,
			capBytes: row.capBytes,
			usedBytes: this.takenBytes(row),
			uses: row.uses + (this.looks.get(row.id)?.n ?? 0),
			lastUsedAt: this.looks.get(row.id)?.at ?? row.lastUsedAt,
			downloads: stat?.downloads ?? 0,
			lastDownloadAt: stat?.lastDownloadAt ?? null,
			revokedAt: row.revokedAt,
			canCopy: this.isOpen(row) && this.addresses.has("link", row.id),
			state:
				row.revokedAt !== null
					? "revoked"
					: row.expiresAt <= now
						? "expired"
						: "active",
		};
	}
}

async function* openSource(
	source: FreezeSource,
	path: string,
	parent: string,
	base: string,
	isDir: boolean,
): AsyncGenerator<Uint8Array> {
	const download = isDir
		? await source.archive({ dir: parent, names: [base] })
		: await source.download(path);
	try {
		for await (const piece of download.body) yield piece as Buffer;
	} catch (error) {
		download.abort();
		throw error;
	} finally {
		download.done();
	}
}

const hostnameMissing = () =>
	new NeoError(
		"CONFLICT",
		"Publish a Drop hostname first (Drop settings, Public hostname)",
	);

const newId = (): string => randomBytes(9).toString("base64url");

/** Why a change was refused, in the words a person can act on. */
export function changeError(input: {
	expiresDays?: number;
	password?: string | null;
	title?: string;
}): string {
	if (
		input.expiresDays !== undefined &&
		!LinkExpiryDays.safeParse(input.expiresDays).success
	) {
		return "A link lasts 1 to 30 days";
	}
	if (
		typeof input.password === "string" &&
		!LinkPassword.safeParse(input.password).success
	) {
		return "A password has 12 to 512 characters";
	}
	return "That change is not valid";
}

/** At most `bytes` of a name, without splitting a character. */
function cutTo(name: string, bytes: number): string {
	let cut = name;
	while (Buffer.byteLength(cut) > bytes) {
		cut = Array.from(cut).slice(0, -1).join("");
	}
	return cut;
}

/** A name for each item inside one folder: two that differ only in case would be one file on some disks. */
function distinctNames(rows: { name: string; kind: string }[]): string[] {
	const taken = new Set<string>();
	return rows.map(({ name, kind }) => {
		const dot = kind === "folder" ? -1 : name.lastIndexOf(".");
		const stem = dot > 0 ? name.slice(0, dot) : name;
		const ext = dot > 0 ? name.slice(dot) : "";
		let next = name;
		for (let n = 2; taken.has(next.toLowerCase()); n++) {
			// cut, so that the number still fits a file name
			const end = ` (${n})${Buffer.byteLength(ext) <= 20 ? ext : ""}`;
			next = `${cutTo(stem, SEGMENT_MAX_BYTES - Buffer.byteLength(end))}${end}`;
		}
		taken.add(next.toLowerCase());
		return next;
	});
}

/** The options of a link, checked: 1 to 30 days, a password of 12 to 512 characters, a cap only on an upload-only link. */
function checkedOptions(input: {
	kind: "download" | "upload";
	expiresDays?: number;
	password?: string;
	capBytes?: number;
}): { expiresDays?: number; password?: string; capBytes?: number } {
	if (
		input.expiresDays !== undefined &&
		!LinkExpiryDays.safeParse(input.expiresDays).success
	) {
		throw new DropError("bad-input", "A link lasts 1 to 30 days");
	}
	if (
		input.password !== undefined &&
		!LinkPassword.safeParse(input.password).success
	) {
		throw new DropError("bad-input", "A password has 12 to 512 characters");
	}
	if (
		input.capBytes !== undefined &&
		(!Number.isSafeInteger(input.capBytes) || input.capBytes <= 0)
	) {
		throw new DropError("bad-input", "The size limit must be more than 0");
	}
	if (input.kind === "download" && input.capBytes !== undefined) {
		throw new DropError(
			"bad-input",
			"Only an upload-only link has a size limit",
		);
	}
	return {
		...(input.expiresDays !== undefined
			? { expiresDays: input.expiresDays }
			: {}),
		...(input.password !== undefined ? { password: input.password } : {}),
		...(input.capBytes !== undefined ? { capBytes: input.capBytes } : {}),
	};
}

/** What `shareFromFiles` answers: the link when the copy was quick, the running copy when it was not; and what the zip left out. */
export type FreezeStarted = DropFreezeStatus & {
	skipped: number;
};
