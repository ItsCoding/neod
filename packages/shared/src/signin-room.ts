// Sign-ins that are under way are kept in a room of a fixed size, by the public sign-in and by neod. One address or network
// must not be able to push out another's: when it is full, the busiest network pays, and never somebody who is half through.

/** The network a sender is in: an IPv4 /24, an IPv6 /48. What is no address is one network of its own. */
export function networkOf(ip: string | undefined): string {
	const text = (ip ?? "").toLowerCase();
	const v4 = /^(?:::ffff:)?(\d{1,3}\.\d{1,3}\.\d{1,3})\.\d{1,3}$/.exec(text);
	if (v4) return v4[1] as string;
	if (!/^[0-9a-f:]+$/.test(text) || !text.includes(":")) return "";
	const [head = "", tail] = text.split("::");
	const left = head ? head.split(":") : [];
	const right = tail ? tail.split(":") : [];
	const zeros =
		tail === undefined ? 0 : Math.max(0, 8 - left.length - right.length);
	return [...left, ...Array<string>(zeros).fill("0"), ...right]
		.slice(0, 3)
		.map((group) => Number.parseInt(group || "0", 16).toString(16))
		.join(":");
}

export interface RoomLimits {
	max: number;
	perNetwork: number;
	/** A network that holds this many or fewer never gives one up. */
	quiet: number;
}

/**
 * Whether one more of `network` goes in. `held` is what is there, the oldest first, each with its network. "yes": there is
 * room; `drop`: take it in and drop that one; "no": refuse it.
 */
export function roomFor<K>(
	held: Iterable<readonly [K, string]>,
	network: string,
	limits: RoomLimits,
): "yes" | "no" | { drop: K } {
	const count = new Map<string, number>();
	const oldest = new Map<string, K>();
	let size = 0;
	for (const [key, of] of held) {
		size += 1;
		count.set(of, (count.get(of) ?? 0) + 1);
		if (!oldest.has(of)) oldest.set(of, key);
	}
	const mine = count.get(network) ?? 0;
	if (mine >= limits.perNetwork) return "no";
	if (size < limits.max) return "yes";
	let busiest = "";
	let most = 0;
	for (const [of, n] of count)
		if (n > most) {
			busiest = of;
			most = n;
		}
	if (mine >= most || most <= limits.quiet) return "no";
	return { drop: oldest.get(busiest) as K };
}
