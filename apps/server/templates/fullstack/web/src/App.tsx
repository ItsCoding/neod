import { useEffect, useState } from "react";

type Hello = { message: string; visits: number };

export function App() {
	const [hello, setHello] = useState<Hello | null>(null);

	useEffect(() => {
		fetch("/api/hello")
			.then((res) => res.json() as Promise<Hello>)
			.then(setHello)
			.catch(() => setHello(null));
	}, []);

	return (
		<main>
			<h1>Hello from your app</h1>
			<p>
				{hello
					? `${hello.message}, visit number ${hello.visits}`
					: "Waiting for the API ..."}
			</p>
		</main>
	);
}
