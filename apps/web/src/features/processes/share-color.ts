/**
 * A share's colour, by its name: the parts of the tab have other lists of shares, and a share keeps its colour across
 * them. Given out in the order the names are first asked for.
 */
const places = new Map<string, number>();

export function shareColor(share: string): number {
	const known = places.get(share);
	if (known !== undefined) return known;
	const place = places.size;
	places.set(share, place);
	return place;
}
