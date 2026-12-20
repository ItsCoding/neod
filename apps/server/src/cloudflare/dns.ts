import { NeoError } from "@neo/shared";
import { type CloudflareClient, pathId } from "./client.js";
import { type Guard, OWNER_PREFIX } from "./guard.js";

// DNS for public names: one proxied CNAME per name to `<tunnel id>.cfargotunnel.com`, tagged `neo:<kind>:<id>` in the
// record's comment. neo creates a record only when the name is free, changes or deletes only records that carry its
// tag, and reports anything else as a conflict, never overwriting it.

export interface DnsRecord {
	id: string;
	type: string;
	name: string;
	content: string;
	proxied?: boolean;
	comment?: string;
}

export interface DnsDeps {
	client: CloudflareClient;
	guard: Guard;
	zoneId: string;
}

export type EnsureCname =
	| { state: "ok"; id: string }
	| { state: "conflict"; id: string; type: string; content: string };

export const tunnelTarget = (tunnelId: string) =>
	`${tunnelId}.cfargotunnel.com`;
export const ownerComment = (kind: string, id: string) =>
	`${OWNER_PREFIX}${kind}:${id}`;

async function recordsNamed(
	d: DnsDeps,
	hostname: string,
): Promise<DnsRecord[]> {
	return d.client.call<DnsRecord[]>(
		"GET",
		`/zones/${pathId(d.zoneId)}/dns_records`,
		{ query: { name: hostname, per_page: "50" } },
	);
}

export async function ensureCname(
	d: DnsDeps,
	hostnameIn: string,
	tunnelId: string,
	comment: string,
): Promise<EnsureCname> {
	d.guard.assertZone(d.zoneId);
	d.guard.assertTunnel(tunnelId);
	const hostname = d.guard.assertPublicName(hostnameIn);
	const found = await recordsNamed(d, hostname);
	const want = tunnelTarget(tunnelId);
	const other = found.find((r) => !(d.guard.owns(r) && r.type === "CNAME"));
	if (other)
		return {
			state: "conflict",
			id: other.id,
			type: other.type,
			content: other.content,
		};
	const mine = found[0];
	if (mine) {
		if (
			mine.content !== want ||
			mine.proxied !== true ||
			mine.comment !== comment
		)
			await d.client.call(
				"PUT",
				`/zones/${pathId(d.zoneId)}/dns_records/${pathId(mine.id)}`,
				{
					body: {
						type: "CNAME",
						name: hostname,
						content: want,
						proxied: true,
						ttl: 1,
						comment,
					},
				},
			);
		return { state: "ok", id: mine.id };
	}
	const created = await d.client.call<DnsRecord>(
		"POST",
		`/zones/${pathId(d.zoneId)}/dns_records`,
		{
			body: {
				type: "CNAME",
				name: hostname,
				content: want,
				proxied: true,
				ttl: 1,
				comment,
			},
		},
	);
	return { state: "ok", id: created.id };
}

/** Deletes the record only when it is neo's. Returns whether something was deleted ("foreign" leaves it untouched). */
export async function removeRecord(
	d: DnsDeps,
	hostnameIn: string,
	recordId: string,
): Promise<"deleted" | "absent" | "foreign"> {
	d.guard.assertZone(d.zoneId);
	const hostname = d.guard.assertPublicName(hostnameIn);
	const record = (await recordsNamed(d, hostname)).find(
		(r) => r.id === recordId,
	);
	if (!record) return "absent";
	if (!d.guard.owns(record)) return "foreign";
	await d.client.call(
		"DELETE",
		`/zones/${pathId(d.zoneId)}/dns_records/${pathId(record.id)}`,
	);
	return "deleted";
}

/**
 * The owner confirmed: a foreign CNAME for this name now points at the tunnel and carries neo's tag. Only a CNAME can be
 * rewritten in place; a record of another type has to be removed in Cloudflare first.
 */
export async function takeOver(
	d: DnsDeps,
	hostnameIn: string,
	tunnelId: string,
	comment: string,
): Promise<string> {
	d.guard.assertZone(d.zoneId);
	d.guard.assertTunnel(tunnelId);
	const hostname = d.guard.assertPublicName(hostnameIn);
	const found = await recordsNamed(d, hostname);
	const record = found[0];
	if (!record)
		throw new NeoError("NOT_FOUND", "There is no record to take over");
	if (found.length > 1 || record.type !== "CNAME")
		throw new NeoError(
			"CONFLICT",
			`The name has a ${record.type} record: remove it in Cloudflare first`,
		);
	await d.client.call(
		"PUT",
		`/zones/${pathId(d.zoneId)}/dns_records/${pathId(record.id)}`,
		{
			body: {
				type: "CNAME",
				name: hostname,
				content: tunnelTarget(tunnelId),
				proxied: true,
				ttl: 1,
				comment,
			},
		},
	);
	return record.id;
}

/**
 * What the records of a name are, seen from the tunnel:
 * - `missing`: none;
 * - `ok`: one CNAME of neo's, to this tunnel, proxied;
 * - `not-proxied` / `wrong-target`: one CNAME of neo's (it carries the tag) that is not as it should be: neo may repair it;
 * - `foreign`: anything else (somebody else's record, another type, several records): never touched without the owner.
 * - `other-neo` (only when the row's own tag is given): a neo-tagged CNAME that is wrong but carries ANOTHER tag (another row, another
 *   neo installation sharing the zone): not this row's to repair, so it is never written, only reported.
 */
export type DnsInspection =
	| { kind: "missing" }
	| { kind: "ok"; record: DnsRecord }
	| { kind: "not-proxied"; record: DnsRecord }
	| { kind: "wrong-target"; record: DnsRecord }
	| { kind: "other-neo"; record: DnsRecord }
	| { kind: "foreign"; records: DnsRecord[] };

/**
 * Classifies the records found for a name (pure: the health report and the sync share it). `tag` is the exact tag of the
 * row asking (`neo:<kind>:<id>`); with it, a wrong record that carries a different tag is `other-neo`, not repairable.
 */
export function classify(
	guard: Guard,
	found: readonly DnsRecord[],
	tunnelId: string,
	tag?: string,
): DnsInspection {
	const [only] = found;
	if (!only) return { kind: "missing" };
	if (found.length > 1 || only.type !== "CNAME" || !guard.owns(only))
		return { kind: "foreign", records: [...found] };
	const wrongTarget = only.content !== tunnelTarget(tunnelId);
	if (
		tag !== undefined &&
		only.comment !== tag &&
		(wrongTarget || only.proxied !== true)
	)
		return { kind: "other-neo", record: only };
	if (wrongTarget) return { kind: "wrong-target", record: only };
	return only.proxied === true
		? { kind: "ok", record: only }
		: { kind: "not-proxied", record: only };
}

/** The records found for a name (read-only; the health report classifies them). */
export async function lookup(
	d: DnsDeps,
	hostnameIn: string,
): Promise<DnsRecord[]> {
	d.guard.assertZone(d.zoneId);
	return recordsNamed(d, d.guard.assertPublicName(hostnameIn));
}

/** The records of a name, classified. Read-only. */
export async function inspect(
	d: DnsDeps,
	hostnameIn: string,
	tunnelId: string,
	tag?: string,
): Promise<DnsInspection> {
	const hostname = d.guard.assertPublicName(hostnameIn);
	return classify(d.guard, await recordsNamed(d, hostname), tunnelId, tag);
}

/** What the record for this name looks like to the tunnel: ok, missing, conflict. */
export async function dnsState(
	d: DnsDeps,
	hostnameIn: string,
	tunnelId: string,
): Promise<"ok" | "missing" | "conflict"> {
	const seen = await inspect(d, hostnameIn, tunnelId);
	return seen.kind === "missing"
		? "missing"
		: seen.kind === "ok" || seen.kind === "not-proxied"
			? "ok"
			: "conflict";
}

/**
 * The records neo tagged in the zone (`comment` starts with `neo:`): a list to compare with the names neo holds. Read-only.
 * The filter is done by Cloudflare and again here, so a zone that ignores it still gives the right answer.
 */
export async function taggedRecords(d: DnsDeps): Promise<DnsRecord[]> {
	d.guard.assertZone(d.zoneId);
	const found = await d.client.call<DnsRecord[]>(
		"GET",
		`/zones/${pathId(d.zoneId)}/dns_records`,
		{ query: { "comment.startswith": OWNER_PREFIX, per_page: "500" } },
	);
	return (found ?? []).filter((r) => d.guard.owns(r));
}

/**
 * Whether the owner's confirmation can be carried out, before anything is written: the one record there is must be a CNAME.
 * Returns that record, or null when the name has no record any more (then there is nothing to take over: it is created).
 */
export async function checkTakeOver(
	d: DnsDeps,
	hostnameIn: string,
): Promise<DnsRecord | null> {
	d.guard.assertZone(d.zoneId);
	const hostname = d.guard.assertPublicName(hostnameIn);
	const found = await recordsNamed(d, hostname);
	const record = found[0];
	if (!record) return null;
	if (found.length > 1 || record.type !== "CNAME")
		throw new NeoError(
			"CONFLICT",
			`The name has a ${record.type} record: remove it in Cloudflare first`,
		);
	return record;
}
