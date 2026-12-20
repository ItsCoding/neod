import { FeatureId } from "@neo/shared";

/**
 * The comma list of `NEO_FEATURES`, split into the ids this release knows and the ones it does not. An unknown id is not an
 * error: a release started with a list written by a newer one (after a rollback) or by an older installer must still come
 * up, so unknown ids are dropped and reported (the caller logs them), never thrown. Blank items and repeats are ignored.
 */
export function parseFeatureList(raw: string): {
	features: FeatureId[];
	unknown: string[];
} {
	const features: FeatureId[] = [];
	const unknown: string[] = [];
	for (const item of raw
		.split(",")
		.map((part) => part.trim())
		.filter(Boolean)) {
		const parsed = FeatureId.safeParse(item);
		if (parsed.success) {
			if (!features.includes(parsed.data)) features.push(parsed.data);
		} else if (!unknown.includes(item)) {
			unknown.push(item);
		}
	}
	return { features, unknown };
}
