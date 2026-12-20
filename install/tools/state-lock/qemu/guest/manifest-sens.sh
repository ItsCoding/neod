#!/bin/bash
# Items 92 and 119 (Debian 13 tools) and 130: the manifest on a small tree that has what the real state has (hard links, a symlink, an empty folder, xattrs and ACLs, a whiteout char device 0:0, odd modes, a sparse file),
# built from the source, copied with the flags of phase 1 (rsync -aHAX -x --numeric-ids --sparse), verified; then ONE change at a time on the copy: every one must fail the verify and name the path.
set -u
M=/home/user/neo/install/tools/state-lock/manifest.sh
[ -f "$M" ] || M=/usr/local/lib/neo/state-lock/manifest.sh
W=/var/tmp/manifest-sens
rm -rf "$W"
mkdir -p "$W/src/t1" "$W/src/t2" "$W/out"
cat >"$W/binds.list" <<'EOF'
dir /t1
dir /t2
EOF
S="$W/src"
echo alpha >"$S/t1/a.txt"
ln "$S/t1/a.txt" "$S/t1/a-hard.txt"
ln -s a.txt "$S/t1/sym"
mkdir "$S/t1/empty" "$S/t1/sub"
echo beta >"$S/t1/sub/b.txt"
chmod 640 "$S/t1/sub/b.txt"
chown 1234:5678 "$S/t1/sub/b.txt"
setfattr -n user.neo -v hello "$S/t1/sub/b.txt"
setfacl -m u:nobody:r "$S/t1/a.txt"
mknod "$S/t1/whiteout" c 0 0
dd if=/dev/zero of="$S/t1/sparse.bin" bs=1M count=0 seek=8 2>/dev/null
echo tail >>"$S/t1/sparse.bin"
echo gamma >"$S/t2/g.txt"
ln "$S/t2/g.txt" "$S/t1/cross-link.txt"
head -c 4096 /dev/urandom >"$S/t2/rand.bin"
t0=$(date +%s)
bash "$M" build --base "$S" --list "$W/binds.list" >"$W/m.tsv" 2>"$W/build.err"
rc=$?
expect_eq 119 "manifest.sh build on this Debian (exit code)" 0 "$rc"
info 119 "build took $(( $(date +%s) - t0 )) s, $(wc -l <"$W/m.tsv") lines; stderr: $(head -c 200 "$W/build.err")"
grep -c '^X' "$W/m.tsv" | xargs -I{} echo "CHECK INFO 119 {} X lines (getfattr/ACL entries)"
grep -P '^T\tc\t' "$W/m.tsv" | head -2 | sed 's/^/CHECK INFO 119 whiteout line: /'
# copy as phase 1 does (one call per bind target, so the cross link is not kept)
C="$W/copy"
mkdir -p "$C"
for t in t1 t2; do rsync -aHAX -x --numeric-ids --sparse "$S/$t/" "$C/$t/" || fail 92 "rsync of $t failed"; done
bash "$M" verify --base "$C" --list "$W/binds.list" --manifest "$W/m.tsv" --diff-out "$W/diff0" >"$W/v0.out" 2>&1
rc=$?
expect_eq 92 "verify of the plain copy (exit code; the cross link only shows as a note)" 0 "$rc"
grep -i 'cross-link\|link count' "$W/v0.out" | head -3 | cut -c1-200 | sed 's/^/CHECK INFO 130 note: /'
[ -n "$(grep -i 'cross-link' "$W/v0.out")" ] && pass 130 "the verify names the cross-target link path in its note" || fail 130 "no note naming cross-link.txt"
# one change at a time
case_run() { # name path-the-diff-must-name command...
	local name="$1" want="$2"
	shift 2
	rm -rf "$C"
	mkdir -p "$C"
	for t in t1 t2; do rsync -aHAX -x --numeric-ids --sparse "$S/$t/" "$C/$t/"; done
	( cd "$C" && "$@" ) >/dev/null 2>&1
	bash "$M" verify --base "$C" --list "$W/binds.list" --manifest "$W/m.tsv" --diff-out "$W/diff-$name" >"$W/v-$name.out" 2>&1
	rc=$?
	if [ "$rc" -ne 0 ]; then
		if grep -q -- "$want" "$W/diff-$name" "$W/v-$name.out" 2>/dev/null; then pass 92 "$name: verify fails (exit $rc) and its diff names $want"; else fail 92 "$name: verify fails but the diff does not name $want"; fi
	else
		fail 92 "$name: verify passed"
	fi
}
case_run flip-byte /t2/rand.bin sh -c 'printf X | dd of=t2/rand.bin bs=1 seek=100 conv=notrunc 2>/dev/null'
case_run remove-file /t1/sub/b.txt rm t1/sub/b.txt
case_run add-file /t1/new.txt sh -c 'echo extra >t1/new.txt'
case_run change-mode /t1/sub/b.txt chmod 600 t1/sub/b.txt
case_run change-owner /t1/sub/b.txt chown 1:1 t1/sub/b.txt
case_run drop-hard-link /t1/a-hard.txt rm t1/a-hard.txt
case_run remove-empty-dir /t1/empty rmdir t1/empty
case_run remove-whiteout /t1/whiteout rm t1/whiteout
case_run change-xattr /t1/sub/b.txt setfattr -n user.neo -v bye t1/sub/b.txt
case_run drop-acl /t1/a.txt setfacl -b t1/a.txt
case_run change-symlink /t1/sym sh -c 'rm t1/sym && ln -s b.txt t1/sym'
# m3: in place, same size, same mtime
rm -rf "$C"
mkdir -p "$C"
for t in t1 t2; do rsync -aHAX -x --numeric-ids --sparse "$S/$t/" "$C/$t/"; done
mt="$(stat -c %y "$C/t2/rand.bin")"
printf 'Z' | dd of="$C/t2/rand.bin" bs=1 seek=7 conv=notrunc 2>/dev/null
touch -d "$mt" "$C/t2/rand.bin"
if rsync -aHAX -x --numeric-ids --sparse -n -i "$S/t2/" "$C/t2/" | grep -q rand.bin; then info 92 "rsync -n sees the in-place change"; else info 92 "plain rsync does NOT see a same-size same-mtime change (the checksum pass of step 2 is what repairs it)"; fi
rsync -aHAX -x --numeric-ids --sparse -c -n -i "$S/t2/" "$C/t2/" | grep -q rand.bin && pass 92 "rsync -c (the checksum re-copy of step 2) sees the in-place change" || fail 92 "rsync -c does not see it"
bash "$M" verify --base "$C" --list "$W/binds.list" --manifest "$W/m.tsv" >/dev/null 2>&1 && fail 92 "verify passed with an in-place change of the same size and mtime" || pass 92 "verify fails for the in-place change of the same size and mtime"
rm -rf "$W"
