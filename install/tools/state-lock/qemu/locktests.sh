#!/usr/bin/env bash
# S5 against a locked host, through the forwarded lock page (127.0.0.1:8443 -> 10.0.2.15:443). Records into results.tsv (item numbers of MUST-PROVE).
#   locktests.sh wrong       items 4, 6, 14: a cross-origin POST is refused, five wrong passwords answer 401, the sixth 429, the page still answers /status
#   locktests.sh unlock-key  items 5, 53, 64: the recovery key (dashed, lower case) opens the volume
set -u
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
R="bash $HERE/results.sh"
page="https://127.0.0.1:8443"
code() { sed -n 's/^HTTP //p' | tail -1; }
case "${1:-}" in
wrong)
	x="$(curl -sk --max-time 20 -o /dev/null -w '%{http_code}' -X POST "$page/unlock" -H 'content-type: application/json' -H 'Origin: https://evil.example' --data '{"secret":"dry run password one 2026"}')"
	echo "cross-origin POST: $x"
	case "$x" in 4*) $R add 6 pass "a cross-origin POST to /unlock is refused ($x), even with the right password" ;; *) $R add 6 fail "a cross-origin POST answered $x" ;; esac
	for i in 1 2 3 4 5; do
		c="$(bash "$HERE/lockpage.sh" unlock "wrong password number $i" | code)"
		echo "wrong $i: $c"
		[ "$c" = 401 ] || $R add 4 fail "wrong password $i answered $c, not 401"
	done
	c="$(bash "$HERE/lockpage.sh" unlock "wrong password number 6" | code)"
	echo "sixth: $c"
	if [ "$c" = 429 ]; then $R add 6 pass "the 6th wrong try answers 429"; else $R add 6 fail "the 6th try answered $c"; fi
	c="$(bash "$HERE/lockpage.sh" unlock 'dry run password one 2026' | code)"
	echo "right password while limited: $c"
	echo "INFO the right password right after the 6th wrong try answers $c (the rate limit holds the source for its window)"
	bash "$HERE/lockpage.sh" status
	;;
unlock-key)
	key="${2:?recovery key, dashed}"
	lower="$(printf '%s' "$key" | tr 'A-Z' 'a-z')"
	out="$(bash "$HERE/lockpage.sh" unlock "$lower")"
	echo "$out"
	c="$(printf '%s\n' "$out" | code)"
	if [ "$c" = 200 ]; then $R add 64 pass "the recovery key in lower case with dashes opens the volume on the lock page"; else $R add 64 fail "the recovery key answered $c"; fi
	;;
*) echo "usage: locktests.sh wrong|unlock-key KEY" ;;
esac
