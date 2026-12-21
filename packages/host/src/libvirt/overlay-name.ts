// How neod names the working layers it puts on a machine's disk: next to the disk, in the machine pool, with the run
// that made it in the name. `.neo-au-` is the safety snapshot of auto-update, `.neo-bk-` the layer of a backup. The name
// is the only record of a run: whoever finds a layer knows which job to ask about it.

export type OverlayMarker = ".neo-au-" | ".neo-bk-";

const MARKERS: OverlayMarker[] = [".neo-au-", ".neo-bk-"];
const OVERLAY = /(\.neo-au-|\.neo-bk-)([a-z0-9][a-z0-9-]{3,63})\.qcow2$/;

/** The layer of the run `id` for a disk volume: `dev-disk0.qcow2` becomes `dev-disk0.neo-bk-<id>.qcow2`. */
export function overlayName(
	volume: string,
	id: string,
	marker: OverlayMarker,
): string {
	return `${volume.replace(/\.[^.]*$/, "")}${marker}${id}.qcow2`;
}

/** The marker and run id of a volume that is exactly neo's layer (a file on top of one has more after the id). */
export function overlayIdOf(
	volume: string,
): { marker: OverlayMarker; id: string } | null {
	const match = OVERLAY.exec(volume);
	if (!match?.[1] || !match[2]) return null;
	return { marker: match[1] as OverlayMarker, id: match[2] };
}

/** Whether a volume name carries one of neod's layer markers. */
export function isNeoOverlay(volume: string | null): boolean {
	return volume !== null && MARKERS.some((marker) => volume.includes(marker));
}
