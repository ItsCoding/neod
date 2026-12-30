import { router } from "../../trpc.js";
import { auditRouter } from "./audit.js";
import { journalRouter } from "./journal.js";
import { powerRouter } from "./power.js";
import { servicesRouter } from "./services.js";

export const opsRouter = router({
	power: powerRouter,
	services: servicesRouter,
	journal: journalRouter,
	audit: auditRouter,
});
