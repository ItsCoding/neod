const ROWS = Array.from({ length: 200 }, (_, i) => i + 1);

/** Placeholder app (M2): a long list with sticky header, to check that the window body scrolls. */
export default function LongList() {
	return (
		<table className="tbl">
			<thead>
				<tr>
					<th>#</th>
					<th>Name</th>
				</tr>
			</thead>
			<tbody>
				{ROWS.map((n) => (
					<tr key={n}>
						<td>{n}</td>
						<td>Row {n}</td>
					</tr>
				))}
			</tbody>
		</table>
	);
}
