# Regenerates debver-table.txt with the real dpkg. Run it where dpkg is (a Debian host or the dev target):
#   bash gen-debver-table.sh debver-pairs.txt > debver-table.txt
# Each line of the output is `a|b|result`, result -1, 0 or 1 as dpkg --compare-versions says for a against b.
set -eu
while IFS='|' read -r a b; do
	[ -n "$a" ] || continue
	if dpkg --compare-versions "$a" eq "$b" 2>/dev/null; then
		r=0
	elif dpkg --compare-versions "$a" lt "$b" 2>/dev/null; then
		r=-1
	elif dpkg --compare-versions "$a" gt "$b" 2>/dev/null; then
		r=1
	else
		echo "dpkg refused '$a' or '$b'" >&2
		exit 1
	fi
	printf '%s|%s|%s\n' "$a" "$b" "$r"
done <"$1"
