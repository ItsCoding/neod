import { sqliteVecStore } from "./sqlite-vec.js";
import { describeStore } from "./store-contract.js";

// The other store kept beside the one in use: it does what every store has to do.
describeStore(sqliteVecStore());
