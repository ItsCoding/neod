import type { BoxedDocker, DockerDriver } from "@neo/host";
import { type BoxId, NeoError } from "@neo/shared";

/** The other box an action names, or undefined for this server (an absent box and "local" both mean this server). */
export const otherBox = (box: BoxId | undefined): BoxId | undefined =>
	box === "local" ? undefined : box;

/** The driver an action with a `box` goes to: this server's own, unless it names another box. */
export function driverOf(
	local: DockerDriver,
	boxes: BoxedDocker | undefined,
	box: BoxId | undefined,
): DockerDriver {
	const other = otherBox(box);
	if (!other) return local;
	if (!boxes) throw new NeoError("NOT_FOUND", "There is no such box");
	return boxes.on(other);
}
