/** The value of a `datetime-local` field for a moment, in the zone of this device. */
export function toField(at: number): string {
	const d = new Date(at);
	const two = (n: number) => String(n).padStart(2, "0");
	return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}T${two(d.getHours())}:${two(d.getMinutes())}`;
}

/** The moment of such a field; null while it is empty or not a time. */
export function fromField(value: string): number | null {
	const at = value ? new Date(value).getTime() : Number.NaN;
	return Number.isNaN(at) ? null : at;
}

/** "2026-12-29-1405", for the name of a file. */
export const fileStamp = (at: number): string =>
	toField(at).replace("T", "-").replace(":", "");

/** A name that is safe in a file name. */
export const fileName = (name: string): string =>
	name.toLowerCase().replace(/[^a-z0-9.-]+/g, "-");
