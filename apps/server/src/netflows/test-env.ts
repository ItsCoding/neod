import { z } from "zod";

/**
 * Mock host only, for the e2e specs: a folder with test GeoIP databases for the Network tab, a learning period of this many
 * milliseconds, and the scripted flows (`NEO_MOCK_FLOWS=e2e`: several owners, a late destination, a lossy window). A real host
 * ignores all three, so a malformed value there must not stop neo: it is read as not set. (`main` warns when the mock host
 * is given a value of NEO_MOCK_FLOWS other than `e2e`.)
 */
export const NetflowsTestEnv = {
	NEO_GEOIP_DIR: z.string().min(1).optional().catch(undefined),
	NEO_NETFLOWS_LEARNING_MS: z.coerce
		.number()
		.int()
		.positive()
		.optional()
		.catch(undefined),
	NEO_MOCK_FLOWS: z.enum(["e2e"]).optional().catch(undefined),
};
