// How much a disk image may grow when it is converted. The head of an image says how large its disk is, and a crafted one can make a few
// hundred kilobytes fill any disk, so what is kept free for it is also the limit of what the converted file may take.

const MIB = 2 ** 20;
/** A compressed QCOW2 holds up to about this many times its size. */
const GROWS = 8;

/** The largest a converted file gets: what can be in the image, never more than its disk, and the tables QCOW2 keeps about it. */
export const convertedRoom = (
	virtualBytes: number,
	fileBytes: number,
): number =>
	Math.min(virtualBytes, fileBytes * GROWS) +
	Math.ceil(virtualBytes / 4096) +
	4 * MIB;

/**
 * The limit for the converted file. What was reserved before anybody had looked into the image (it was not checked, or is compressed) is a
 * guess: such an image may take more, but never more than half of what is free, as the disk in the storage comes on top.
 */
export function convertLimit(o: {
	virtualBytes: number;
	fileBytes: number;
	reserved: number;
	free: number;
}): number {
	const room = convertedRoom(o.virtualBytes, o.fileBytes);
	return room <= o.reserved
		? room
		: Math.max(o.reserved, Math.min(room, Math.floor(o.free / 2)));
}
