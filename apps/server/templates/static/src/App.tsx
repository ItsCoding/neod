import { useState } from "react";

export function App() {
	const [count, setCount] = useState(0);
	return (
		<main>
			<h1>Hello from your app</h1>
			<p>Edit src/App.tsx and the page updates by itself.</p>
			<button type="button" onClick={() => setCount(count + 1)}>
				{`Clicked ${count} times`}
			</button>
		</main>
	);
}
