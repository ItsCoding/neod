// The browsers that ask to be let in (`login_request`) and how each is answered: an approved device of the owner, the NUC's
// power button or `sudo neo device approve`, a refusal, three wrong codes, or time. A request leaves "waiting" once. The rows
// are shared with the CLI and `neo-power`, so every change is one `immediate` transaction: the write lock is taken before
// anything is read. Every query names its columns; the code is read only where a typed one is compared with it, is emptied as
// soon as the request is answered, and is in no list, audit row or error.
import {
	createHash,
	randomBytes,
	randomInt,
	randomUUID,
	timingSafeEqual,
} from "node:crypto";
import {
	type AnsweredBy,
	APPROVAL_BUSY,
	APPROVAL_PUSHES_PER_HOUR,
	APPROVAL_TOO_SOON,
	type ApprovalState,
	type ApproveBrowserResult,
	type BrowserAnswer,
	type BrowserApproval,
	type BrowserRequest,
	CONFIRM_MESSAGE,
	NeoError,
	type Network,
	NOT_APPROVED_BROWSER,
	offersDevices,
	type RefuseBrowserResult,
	type RequestOutcome,
	stillRuns,
	TOO_MANY_WRONG_CODES,
} from "@neo/shared";
import { and, desc, eq, gt, isNull, lt, lte, ne, sql } from "drizzle-orm";
import { readPolicy } from "../access/policy.js";
import type { Db } from "../db/open.js";
import { loginDevice, loginRequest } from "../db/schema.js";
import { limitKeyOf } from "../drop/internal-protocol.js";
import { writeAudit } from "./audit.js";

/** How long a browser waits where only the server answers, and where the owner's devices can. */
export const APPROVAL_MS = 2 * 60 * 1000;
export const APPROVAL_DEVICES_MS = 5 * 60 * 1000;
/** How many browsers wait at once, at most one per address. */
const MAX_WAITING = 3;
/** How often one address may start to wait within a minute, whether or not it gives the place up again. */
const STARTS_A_MINUTE = 5;
const MINUTE_MS = 60_000;
const MAX_WRONG_CODES = 3;
/** Wrong codes of all requests together that stop approving from devices for the rest of the hour. */
const MAX_WRONG_CODES_AN_HOUR = 10;
/** The code of a waiting browser: six of the characters that are not mistaken for one another. */
const CODE_ALPHABET = "23456789abcdefghjkmnpqrstvwxyz";
const CODE_LENGTH = 6;
/** How long an approved request waits for its browser's next poll (the poll runs every 2 s). */
const APPROVED_GRACE_MS = 30_000;
const HOUR_MS = 60 * 60 * 1000;
/** How long an answer is told to a popup that is still open. */
const ANSWERED_SHOWN_MS = 5 * 60 * 1000;
const HISTORY_KEPT = 200;
const HISTORY_SHOWN = 50;
/** Of those shown, at most this many that nobody answered. */
const UNANSWERED_SHOWN = 20;
const NAME_MAX = 60;

export type AtServer = "button" | "cli";
type Method = "password" | "passkey";

/** The fresh confirmation (password or passkey) the approving session brings. */
export interface Confirmation {
	held(): boolean;
	/** A wrong code: the confirmation stays, for approving this request only. */
	keep(): void;
	spend(): void;
}

export interface StartApprovalInput {
	deviceName: string;
	network: Network;
	ip: string;
	via: AtServer;
	/** The network offers the owner's devices. */
	devices?: boolean | undefined;
	/** How the waiting browser proved who it is: `finishApproval` checks it against the rules in force. */
	method: Method;
	/** The passkey that proved it, and whether a code followed: carried to the `login.success` row once it is let in. */
	passkeyId?: string | undefined;
	withCode?: boolean | undefined;
}

export interface Requests {
	/**
	 * A new browser starts to wait and gets the code its page shows. Throws CONFLICT while three wait, or one at this address
	 * does. Whenever a second one asks, admitted or not, those waiting are marked: the power button then approves none.
	 */
	startApproval(input: StartApprovalInput): {
		id: string;
		challenge: string;
		expiresAt: number;
		code: string;
	};
	/** Refuses as `startApproval` would, and marks the same way, without starting anything. */
	refuseWhenBusy(input: Omit<StartApprovalInput, "passkeyId">): void;
	/**
	 * What the browser that holds `challenge` sees; another challenge, address or network (it was started on another one: the
	 * extra LAN ranges changed while it waited, or a loopback address stands for two networks) reads `expired`.
	 */
	approvalState(
		challenge: string,
		ip: string,
		network: Network,
	): {
		state: ApprovalState;
		via?: AtServer | "device";
		approvedBy?: string;
		/** The name the browser asked under: what was on screen when it was approved. */
		deviceName?: string;
		method?: Method;
		passkeyId?: string;
		withCode?: boolean;
	};
	/** The waiting browser gives its place up (its page was left). */
	withdraw(challenge: string, ip: string, network: Network): void;
	/**
	 * At the server. The CLI approves a waiting browser by its code. The button only when exactly one waits, it takes the button,
	 * and no other asked while it did. Null when nothing matched; a press that matched nothing is audited as `power.press`.
	 */
	approve(
		by: AtServer,
		code?: string,
	): { deviceName: string; network: Network } | "wrong-code" | null;
	/** True once for an approved request of this browser. */
	takeApproved(challenge: string, ip: string, network: Network): boolean;
	/**
	 * From an approved device. Nothing of the code is looked at without a fresh confirmation; it is spent only on success.
	 * FORBIDDEN without one, from a device that is not approved, or past the limit of wrong codes.
	 */
	approveFromDevice(input: {
		id: string;
		code: string;
		deviceId: string;
		ip: string;
		confirmation: Confirmation;
	}): ApproveBrowserResult;
	/** "That was not me", from an approved device on any network. Needs no confirmation. */
	refuse(input: {
		id: string;
		deviceId: string;
		ip: string;
	}): RefuseBrowserResult;
	/** The browsers an approved device can answer: those whose network offers devices, oldest first. */
	waiting(): BrowserRequest[];
	/** Of those, the ones answered in the last minutes. */
	answered(): BrowserAnswer[];
	/** The list of browser approvals, newest first. */
	history(): BrowserApproval[];
	/** A new password: whatever waits, or was approved and not picked up, ends. Returns how many. */
	endOpen(): number;
	/** True once per request and at most five times an hour: the right to send a push message about it. */
	claimPush(id: string): boolean;
	/** Told after a change made by this process. Returns how to stop being told. */
	onChange(listener: () => void): () => void;
	/** Told of a browser that starts to wait and that devices can approve. */
	onWaiting(listener: (request: BrowserRequest) => void): () => void;
}

const sha256 = (value: string) =>
	createHash("sha256").update(value).digest("hex");
const sameHash = (a: string, b: string) =>
	a.length === b.length &&
	timingSafeEqual(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
const normalCode = (code: string) => code.replace(/[\s-]/g, "").toLowerCase();

/**
 * What an address counts as, for its one place and its starts a minute: an IPv4 address as itself, also written inside
 * IPv6, and of IPv6 the /64, which one machine has to itself.
 */
const placeOf = (address: string): string => {
	const mapped = /^::ffff:(?:([\d.]+)|([0-9a-f]{1,4}):([0-9a-f]{1,4}))$/i.exec(
		address,
	);
	if (!mapped) return limitKeyOf(address);
	const [, dotted, high = "", low = ""] = mapped;
	if (dotted) return dotted;
	return [high, low]
		.map((group) => Number.parseInt(group, 16))
		.flatMap((group) => [group >> 8, group & 255])
		.join(".");
};

/** The columns anybody may be shown, and what deciding needs. The code and the hashes are not among them. */
const SHOWN = {
	id: loginRequest.id,
	deviceName: loginRequest.deviceName,
	network: loginRequest.network,
	ip: loginRequest.ip,
	via: loginRequest.via,
	devices: loginRequest.devices,
	method: loginRequest.method,
	wrongCodes: loginRequest.wrongCodes,
	contested: loginRequest.contested,
	state: loginRequest.state,
	createdAt: loginRequest.createdAt,
	expiresAt: loginRequest.expiresAt,
	answeredAt: loginRequest.answeredAt,
	answeredVia: loginRequest.answeredVia,
	answeredDeviceId: loginRequest.answeredDeviceId,
	takenAt: loginRequest.takenAt,
};

export function createRequests(db: Db, now: () => number): Requests {
	const changeListeners = new Set<() => void>();
	const waitingListeners = new Set<(request: BrowserRequest) => void>();
	const changed = () => {
		for (const listener of changeListeners) listener();
	};
	/** One transaction that holds the write lock from its first read. */
	const locked = <T>(work: () => T): T =>
		db.$client.transaction(work).immediate();

	const rows = () =>
		db
			.select(SHOWN)
			.from(loginRequest)
			.orderBy(desc(loginRequest.createdAt), desc(sql`rowid`))
			.all();
	type Row = ReturnType<typeof rows>[number];
	const byId = (id: string): Row | undefined =>
		db.select(SHOWN).from(loginRequest).where(eq(loginRequest.id, id)).get();

	/**
	 * A waiting request lives until its end, an approved one a short grace past its answer. One that would live longer than that
	 * was written while the clock was ahead: it has run out, or it would keep its place until the clock got there.
	 */
	const waits = (row: Row, t: number) =>
		row.state === "waiting" &&
		stillRuns(
			row.expiresAt,
			t,
			row.devices ? APPROVAL_DEVICES_MS : APPROVAL_MS,
		);
	const pickedUpLater = (row: Row, t: number) =>
		row.state === "approved" &&
		row.takenAt === null &&
		row.answeredAt !== null &&
		stillRuns(row.answeredAt + APPROVED_GRACE_MS, t, APPROVED_GRACE_MS);

	/** Approved, and no browser picked it up: too late by now, or dropped before (its approver revoked, a new password). */
	const unused = (row: Row, t: number) =>
		row.takenAt === null &&
		row.answeredVia !== null &&
		(row.state === "expired" ||
			(row.state === "approved" && !pickedUpLater(row, t)));

	/** Writes down that the waiting requests past their end ran out. */
	const sweep = (t: number): void => {
		const over = db
			.select(SHOWN)
			.from(loginRequest)
			.where(eq(loginRequest.state, "waiting"))
			.all()
			.filter((row) => !waits(row, t));
		for (const row of over)
			db.update(loginRequest)
				.set({ state: "expired", code: "", answeredAt: t })
				.where(
					and(eq(loginRequest.id, row.id), eq(loginRequest.state, "waiting")),
				)
				.run();
	};
	/** For the lists, which are asked often: the write lock is taken only when a request has run out. */
	const swept = () => {
		const t = now();
		const over = db
			.select(SHOWN)
			.from(loginRequest)
			.where(eq(loginRequest.state, "waiting"))
			.all()
			.some((row) => !waits(row, t));
		if (over) locked(() => sweep(t));
	};

	/** Ends a waiting request: the one place a request leaves "waiting" by somebody's doing. */
	const answer = (
		id: string,
		state: RequestOutcome,
		t: number,
		by: { via?: "device" | "button" | "cli"; deviceId?: string } = {},
	): void => {
		db.update(loginRequest)
			.set({
				state,
				code: "",
				answeredAt: t,
				answeredVia: by.via ?? null,
				answeredDeviceId: by.deviceId ?? null,
			})
			.where(and(eq(loginRequest.id, id), eq(loginRequest.state, "waiting")))
			.run();
	};

	const deviceNames = (): Map<string, string> =>
		new Map(
			db
				.select({ id: loginDevice.id, name: loginDevice.name })
				.from(loginDevice)
				.all()
				.map((d) => [d.id, d.name]),
		);
	const answeredBy = (row: Row, names = deviceNames()): AnsweredBy | null =>
		row.answeredVia === null
			? null
			: {
					via: row.answeredVia,
					device:
						row.answeredDeviceId === null
							? null
							: (names.get(row.answeredDeviceId) ?? null),
				};

	const approvedDevice = (deviceId: string): void => {
		const found = db
			.select({ id: loginDevice.id })
			.from(loginDevice)
			.where(and(eq(loginDevice.id, deviceId), isNull(loginDevice.revokedAt)))
			.get();
		if (!found) throw new NeoError("FORBIDDEN", NOT_APPROVED_BROWSER);
	};

	const rules = () => readPolicy(db).signin;
	/** The network offered devices when the browser asked and still does. */
	const offered = (row: Row, signin = rules()): boolean => {
		const rule = signin[row.network];
		return row.devices && rule.allowed && offersDevices(rule.newDevices);
	};
	/** An approval is picked up only while the network still takes what gave it. */
	const takeable = (row: Row, t: number): boolean => {
		if (!pickedUpLater(row, t)) return false;
		const choice = rules()[row.network].newDevices;
		if (choice === "none") return false;
		return row.answeredVia !== "device" || offersDevices(choice);
	};

	const shownAs = (row: Row): BrowserRequest => ({
		id: row.id,
		browser: row.deviceName,
		network: row.network,
		address: row.ip,
		method: row.method,
		createdAt: row.createdAt,
		expiresAt: row.expiresAt,
		triesLeft: Math.max(0, MAX_WRONG_CODES - row.wrongCodes),
	});

	/** The row of the browser that holds `challenge`. Every row is compared, on both hashes, whatever matches. */
	const rowOf = (challenge: string, ip: string, network: Network) => {
		const challengeHash = sha256(challenge);
		const ipHash = sha256(ip);
		let found: string | undefined;
		for (const row of db
			.select({
				id: loginRequest.id,
				challengeHash: loginRequest.challengeHash,
				ipHash: loginRequest.ipHash,
				network: loginRequest.network,
			})
			.from(loginRequest)
			.all()) {
			const sameChallenge = sameHash(row.challengeHash, challengeHash);
			const sameIp = sameHash(row.ipHash, ipHash);
			if (sameChallenge && sameIp && row.network === network) found = row.id;
		}
		return found === undefined ? undefined : byId(found);
	};

	/** The waiting and the approved that no browser has picked up: what takes a place. */
	const open = (t: number) =>
		rows().filter((row) => waits(row, t) || pickedUpLater(row, t));

	/** Whether one of the three places is free, and `ip` holds none of them. */
	const hasRoom = (taken: readonly Row[], ip: string): boolean =>
		taken.length < MAX_WAITING &&
		!taken.some((row) => placeOf(row.ip) === placeOf(ip));

	/** Counted from the list itself, which is pruned: nothing else grows with the attempts. */
	const tooOften = (t: number, ip: string): boolean =>
		db
			.select({ ip: loginRequest.ip })
			.from(loginRequest)
			.where(
				and(
					gt(loginRequest.createdAt, t - MINUTE_MS),
					lte(loginRequest.createdAt, t),
				),
			)
			.all()
			.filter((row) => placeOf(row.ip) === placeOf(ip)).length >=
		STARTS_A_MINUTE;

	/** The addresses whose refused try was written down within the last minute. */
	const noted = new Map<string, number>();
	/** The audit log keeps every row: of the refused tries of one address, one a minute is written down. */
	const toNote = (t: number, ip: string): boolean => {
		for (const [place, at] of noted)
			if (!stillRuns(at + MINUTE_MS, t, MINUTE_MS)) noted.delete(place);
		if (noted.has(placeOf(ip))) return false;
		noted.set(placeOf(ip), t);
		return true;
	};

	/**
	 * Says whether `ip` may wait too, and if not, why. A second one that asks marks those that do, whatever the answer; one that
	 * asks too often leaves no audit row. Inside a transaction.
	 */
	const admit = (
		t: number,
		ip: string,
		detail: Record<string, unknown>,
	): { refusal: string | null; others: boolean } => {
		sweep(t);
		const taken = open(t);
		const room = hasRoom(taken, ip);
		const soon = tooOften(t, ip);
		if (taken.length > 0) {
			for (const row of taken)
				db.update(loginRequest)
					.set({ contested: true })
					.where(eq(loginRequest.id, row.id))
					.run();
			if (!soon && (room || toNote(t, ip)))
				writeAudit(db, t, { action: "device.approval.contested", ip, detail });
		}
		const refusal = !room ? APPROVAL_BUSY : soon ? APPROVAL_TOO_SOON : null;
		return { refusal, others: taken.length > 0 };
	};

	/** The list is short. What the hourly limits count stays for its hour, and what somebody answered is counted apart. */
	const prune = (t: number): void => {
		db.run(sql`
			delete from login_request
			where state != 'waiting'
				and coalesce(pushed_at, 0) <= ${t - HOUR_MS}
				and coalesce(wrong_at, 0) <= ${t - HOUR_MS}
				and id not in (select id from login_request where answered_via is null order by rowid desc limit ${HISTORY_KEPT})
				and id not in (select id from login_request where answered_via is not null order by rowid desc limit ${HISTORY_KEPT})
		`);
	};

	const detailOf = (
		input: Pick<
			StartApprovalInput,
			"network" | "via" | "method" | "deviceName"
		>,
	) => ({
		network: input.network,
		via: input.via,
		method: input.method,
		deviceName: input.deviceName.trim().slice(0, NAME_MAX) || "Browser",
	});

	return {
		startApproval(input) {
			const t = now();
			const { ip, devices = false } = input;
			const id = randomUUID();
			const challenge = randomBytes(32).toString("base64url");
			const expiresAt = t + (devices ? APPROVAL_DEVICES_MS : APPROVAL_MS);
			const code = Array.from(
				{ length: CODE_LENGTH },
				() => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)],
			).join("");
			const detail = detailOf(input);
			const refusal = locked(() => {
				const { refusal, others } = admit(t, ip, detail);
				if (refusal) return refusal;
				db.insert(loginRequest)
					.values({
						id,
						challengeHash: sha256(challenge),
						ipHash: sha256(ip),
						ip,
						deviceName: detail.deviceName,
						network: input.network,
						via: input.via,
						devices,
						method: input.method,
						passkeyId: input.passkeyId ?? null,
						withCode: input.withCode === true,
						code,
						contested: others,
						createdAt: t,
						expiresAt,
					})
					.run();
				writeAudit(db, t, { action: "device.approval.started", ip, detail });
				prune(t);
				return null;
			});
			// thrown outside the transaction: the mark stays
			if (refusal) throw new NeoError("CONFLICT", refusal);
			changed();
			const row = byId(id);
			if (row && offered(row))
				for (const listener of waitingListeners) listener(shownAs(row));
			return { id, challenge, expiresAt, code };
		},

		refuseWhenBusy(input) {
			const t = now();
			const refusal = locked(() => {
				sweep(t);
				const free = hasRoom(open(t), input.ip) && !tooOften(t, input.ip);
				// a browser that may still wait is marked when it starts to
				return free ? null : admit(t, input.ip, detailOf(input)).refusal;
			});
			if (refusal) throw new NeoError("CONFLICT", refusal);
		},

		approvalState(challenge, ip, network) {
			const t = now();
			const row = rowOf(challenge, ip, network);
			if (!row) return { state: "expired" };
			const proof = () => {
				const passkey = db
					.select({
						passkeyId: loginRequest.passkeyId,
						withCode: loginRequest.withCode,
					})
					.from(loginRequest)
					.where(eq(loginRequest.id, row.id))
					.get();
				return {
					method: row.method,
					...(passkey?.passkeyId != null && { passkeyId: passkey.passkeyId }),
					withCode: passkey?.withCode === true,
				};
			};
			if (waits(row, t))
				return {
					state: row.contested ? "waiting-several" : "waiting",
					via: row.via,
					...proof(),
				};
			if (takeable(row, t))
				return {
					state: "approved",
					via: row.answeredVia ?? row.via,
					deviceName: row.deviceName,
					...(row.answeredDeviceId !== null && {
						approvedBy: row.answeredDeviceId,
					}),
					...proof(),
				};
			if (row.state === "refused" || row.state === "too-many")
				return { state: row.state };
			return { state: "expired" };
		},

		withdraw(challenge, ip, network) {
			const t = now();
			const gone = locked(() => {
				sweep(t);
				const row = rowOf(challenge, ip, network);
				if (row?.state !== "waiting") return false;
				answer(row.id, "expired", t);
				writeAudit(db, t, {
					action: "device.approval.withdrawn",
					ip,
					detail: { network, deviceName: row.deviceName },
				});
				return true;
			});
			if (gone) changed();
		},

		approve(by, code) {
			const t = now();
			const result = locked(() => {
				sweep(t);
				const waiting = db
					.select({ ...SHOWN, code: loginRequest.code })
					.from(loginRequest)
					.where(eq(loginRequest.state, "waiting"))
					.all();
				const [only, ...others] = waiting;
				let row: (typeof waiting)[number] | undefined;
				if (by === "button") {
					if (
						only &&
						others.length === 0 &&
						only.via === "button" &&
						!only.contested
					)
						row = only;
					if (!row) {
						writeAudit(db, t, { action: "power.press" });
						return null;
					}
				} else {
					if (!only) return null;
					const typed = sha256(normalCode(code ?? ""));
					for (const candidate of waiting)
						if (
							sameHash(typed, sha256(candidate.code)) &&
							candidate.code !== ""
						)
							row = candidate;
					if (!row) return "wrong-code" as const;
				}
				answer(row.id, "approved", t, { via: by });
				writeAudit(db, t, {
					action: `device.approved ${by}`,
					detail: { network: row.network, deviceName: row.deviceName },
				});
				return { deviceName: row.deviceName, network: row.network };
			});
			if (result !== null && result !== "wrong-code") changed();
			return result;
		},

		takeApproved(challenge, ip, network) {
			const t = now();
			return locked(() => {
				const row = rowOf(challenge, ip, network);
				if (!row || !takeable(row, t)) return false;
				db.update(loginRequest)
					.set({ takenAt: t })
					.where(eq(loginRequest.id, row.id))
					.run();
				return true;
			});
		},

		approveFromDevice({ id, code, deviceId, ip, confirmation }) {
			const t = now();
			const result = locked((): ApproveBrowserResult => {
				approvedDevice(deviceId);
				sweep(t);
				const row = byId(id);
				if (!row)
					return { outcome: "closed", state: "expired", answeredBy: null };
				if (row.state !== "waiting")
					return {
						outcome: "closed",
						state: row.state,
						answeredBy: answeredBy(row),
					};
				if (!offered(row)) return { outcome: "not-offered" };
				// before the code: without it, the right and a wrong code would answer differently
				if (!confirmation.held())
					throw new NeoError("FORBIDDEN", CONFIRM_MESSAGE);
				const wrong =
					db
						.select({ n: sql<number>`coalesce(sum(wrong_codes), 0)` })
						.from(loginRequest)
						.where(
							and(
								gt(loginRequest.wrongAt, t - HOUR_MS),
								lt(loginRequest.wrongAt, t + HOUR_MS),
							),
						)
						.get()?.n ?? 0;
				if (wrong >= MAX_WRONG_CODES_AN_HOUR)
					throw new NeoError("FORBIDDEN", TOO_MANY_WRONG_CODES);
				const stored =
					db
						.select({ code: loginRequest.code })
						.from(loginRequest)
						.where(eq(loginRequest.id, id))
						.get()?.code ?? "";
				const detail = {
					network: row.network,
					deviceName: row.deviceName,
					by: deviceId,
				};
				if (
					stored === "" ||
					!sameHash(sha256(normalCode(code)), sha256(stored))
				) {
					const wrongCodes = row.wrongCodes + 1;
					db.update(loginRequest)
						.set({ wrongCodes, wrongAt: t })
						.where(eq(loginRequest.id, id))
						.run();
					const triesLeft = Math.max(0, MAX_WRONG_CODES - wrongCodes);
					writeAudit(db, t, {
						actor: "owner",
						action: "device.approval.wrong-code",
						ip,
						detail: { ...detail, triesLeft },
					});
					if (triesLeft === 0)
						answer(id, "too-many", t, { via: "device", deviceId });
					confirmation.keep();
					return { outcome: "wrong-code", triesLeft };
				}
				confirmation.spend();
				answer(id, "approved", t, { via: "device", deviceId });
				writeAudit(db, t, {
					actor: "owner",
					action: "device.approved device",
					ip,
					detail,
				});
				return { outcome: "approved" };
			});
			changed();
			return result;
		},

		refuse({ id, deviceId, ip }) {
			const t = now();
			const result = locked((): RefuseBrowserResult => {
				approvedDevice(deviceId);
				sweep(t);
				const row = byId(id);
				if (!row)
					return {
						outcome: "closed",
						state: "expired",
						answeredBy: null,
						method: null,
					};
				if (row.state !== "waiting")
					return {
						outcome: "closed",
						state: row.state,
						answeredBy: answeredBy(row),
						method: row.method,
					};
				answer(id, "refused", t, { via: "device", deviceId });
				writeAudit(db, t, {
					actor: "owner",
					action: "device.approval.refused",
					ip,
					detail: {
						network: row.network,
						deviceName: row.deviceName,
						by: deviceId,
					},
				});
				return { outcome: "refused", method: row.method };
			});
			changed();
			return result;
		},

		waiting() {
			swept();
			const t = now();
			const signin = rules();
			return rows()
				.filter((row) => waits(row, t) && offered(row, signin))
				.reverse()
				.map(shownAs);
		},

		answered() {
			swept();
			const t = now();
			const names = deviceNames();
			return rows().flatMap((row) =>
				row.state !== "waiting" &&
				row.devices &&
				row.answeredAt !== null &&
				stillRuns(row.answeredAt + ANSWERED_SHOWN_MS, t, ANSWERED_SHOWN_MS)
					? [
							{
								id: row.id,
								browser: row.deviceName,
								network: row.network,
								outcome: row.state,
								answeredBy: answeredBy(row, names),
								at: row.answeredAt,
							},
						]
					: [],
			);
		},

		history() {
			swept();
			const t = now();
			const names = deviceNames();
			// What somebody answered and what nobody did are counted apart: whoever knows the password can fill only the second.
			let answered = 0;
			let unanswered = 0;
			return rows()
				.filter((row) =>
					row.answeredVia === null
						? ++unanswered <= UNANSWERED_SHOWN
						: ++answered <= HISTORY_SHOWN,
				)
				.map((row) => ({
					id: row.id,
					browser: row.deviceName,
					network: row.network,
					address: row.ip,
					method: row.method,
					createdAt: row.createdAt,
					outcome: unused(row, t) ? ("unused" as const) : row.state,
					answeredBy: answeredBy(row, names),
					answeredAt: row.answeredAt,
				}));
		},

		endOpen() {
			const t = now();
			const ended = locked(() => {
				sweep(t);
				const taken = open(t);
				for (const row of taken)
					db.update(loginRequest)
						.set({ state: "expired", code: "", answeredAt: t })
						.where(
							and(
								eq(loginRequest.id, row.id),
								ne(loginRequest.state, "expired"),
							),
						)
						.run();
				return taken.length;
			});
			if (ended > 0) changed();
			return ended;
		},

		claimPush(id) {
			const t = now();
			return locked(() => {
				const row = byId(id);
				if (!row || !waits(row, t)) return false;
				const sent =
					db
						.select({ n: sql<number>`count(*)` })
						.from(loginRequest)
						.where(
							and(
								gt(loginRequest.pushedAt, t - HOUR_MS),
								lt(loginRequest.pushedAt, t + HOUR_MS),
							),
						)
						.get()?.n ?? 0;
				if (sent >= APPROVAL_PUSHES_PER_HOUR) return false;
				return (
					db
						.update(loginRequest)
						.set({ pushedAt: t })
						.where(and(eq(loginRequest.id, id), isNull(loginRequest.pushedAt)))
						.run().changes > 0
				);
			});
		},

		onChange(listener) {
			changeListeners.add(listener);
			return () => changeListeners.delete(listener);
		},

		onWaiting(listener) {
			waitingListeners.add(listener);
			return () => waitingListeners.delete(listener);
		},
	};
}
