-- neod (the database, part of neod's encrypted self backup): the public half of each key that signs the pass an app is told
-- who signed in with. The private half is sealed in `sealed_secret` as `app-login/pass-key/<id>`. `signs_from`: a new key is
-- listed before it signs. `retired_at`: from then on it is no longer listed.
CREATE TABLE IF NOT EXISTS `app_pass_key` (
	`id` text PRIMARY KEY NOT NULL,
	`public_jwk` text NOT NULL,
	`created_at` integer NOT NULL,
	`signs_from` integer NOT NULL,
	`retired_at` integer
);
