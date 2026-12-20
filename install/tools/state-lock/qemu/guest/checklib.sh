# Helpers for the guest check scripts (vmssh.sh --script puts this file in front of the script). Output lines:
#   CHECK <PASS|FAIL|INFO> <item> <text>
# The harness greps them into the results; a FAIL is a finding.
pass() { printf 'CHECK PASS %s %s\n' "$1" "$2"; }
fail() { printf 'CHECK FAIL %s %s\n' "$1" "$2"; }
info() { printf 'CHECK INFO %s %s\n' "$1" "$2"; }
# expect_eq ITEM TEXT WANT GOT
expect_eq() { if [ "$3" = "$4" ]; then pass "$1" "$2 (= $3)"; else fail "$1" "$2 (wanted '$3', got '$4')"; fi; }
# expect_empty ITEM TEXT VALUE
expect_empty() { if [ -z "$3" ]; then pass "$1" "$2 (empty)"; else fail "$1" "$2 (not empty: $(printf '%s' "$3" | head -c 300 | tr '\n' '|'))"; fi; }
# expect_match ITEM TEXT REGEX VALUE
expect_match() { if printf '%s' "$4" | grep -Eq -- "$3"; then pass "$1" "$2"; else fail "$1" "$2 (no match for /$3/ in: $(printf '%s' "$4" | head -c 300 | tr '\n' '|'))"; fi; }
