import { runHardwareContract } from "../contract/hardware.contract.js";
import { createHardwareDriver } from "./hardware.js";
import { MINI_PC } from "./hwmon-fixture.js";

// The real driver over the mini PC's copied /proc and /sys files.
runHardwareContract(() => createHardwareDriver({ root: MINI_PC }));
