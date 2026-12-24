// The pages of the public sign-in. Fixed text only: nothing a visitor sent is ever written into one. No inline script and no
// form: what a button does is in /signin.js, which the policy below allows and nothing else.

export const PAGE_CSP =
	"default-src 'none'; script-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'";

const page = (body: string) =>
	`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>Sign in</title>
</head>
<body>
<main>
<h1>neod</h1>
${body}
</main>
<script src="/signin.js" defer></script>
</body>
</html>
`;

export const homePage = (signedIn: boolean) =>
	page(
		`<p>This is the sign-in for apps.</p>${
			signedIn
				? '\n<p id="status" role="status"></p>\n<button id="signout" type="button">Sign out</button>'
				: ""
		}`,
	);

export const signInPage = () =>
	page(
		'<p id="status" role="status">Sign in to continue to the app.</p>\n<button id="signin" type="button">Use your passkey</button>',
	);

export const noticePage = (text: string) => page(`<p>${text}</p>`);

export const START_AGAIN =
	"This sign-in is over or was not started in this browser. Start again from the app.";
