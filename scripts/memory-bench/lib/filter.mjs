// The filter of a search as SQL, and vectors as SQLite takes them, for the SQLite engines.

export const blobOf = (vector) =>
	Buffer.from(vector.buffer, vector.byteOffset, vector.byteLength);

/** The filter as SQL on `table`, and the values it takes. */
export const filterOf = (filter = {}, table = "") => {
	const parts = [
		["project", "=", filter.project],
		["kind", "=", filter.kind],
		[
			"time",
			">=",
			filter.since === undefined ? undefined : BigInt(filter.since),
		],
	].filter(([, , value]) => value !== undefined);
	return {
		sql: parts
			.map(([column, operator]) => ` and ${table}${column} ${operator} ?`)
			.join(""),
		values: parts.map(([, , value]) => value),
	};
};
