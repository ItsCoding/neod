#!/bin/bash
# G11: the server's parser of `cryptsetup luksDump --dump-json-metadata` (deviceOf in apps/server/src/helper/preboot.ts) against a REAL LUKS2 volume. neod's
# encryption.status gives the card's numbers (cipher, key size, KDF, sector size, key slots); the ground truth comes from the same dump read with jq here.
# Run in the guest as root on the finished encrypted host (neod up).
set -u
API=(/opt/neo/node/bin/node /root/harness/neoapi.mjs)
"${API[@]}" login "an owner password for the dry runs" >/dev/null 2>&1 || fail G11 "neoapi login failed"
st="$("${API[@]}" query encryption.status 2>&1)"
info G11 "encryption.status device: $(printf '%s' "$st" | jq -c '.device // .result.data.json.device // .result.data.device' 2>/dev/null | head -c 400)"
dev="$(printf '%s' "$st" | jq -c '.device // .result.data.json.device // .result.data.device' 2>/dev/null)"
if [ -z "$dev" ] || [ "$dev" = null ]; then
	fail G11 "encryption.status has no device (the parser returned null on the real dump?): $(printf '%s' "$st" | head -c 400)"
	exit 0
fi
uuid="$(printf '%s' "$dev" | jq -r .partUuid)"
node="/dev/disk/by-partuuid/$uuid"
[ -e "$node" ] || { fail G11 "the partition $node of the status does not exist"; exit 0; }
dump="$(cryptsetup luksDump --dump-json-metadata "$node" 2>&1)"
want_cipher="$(printf '%s' "$dump" | jq -r '[.segments[] | select(.type=="crypt")][0].encryption')"
want_ssize="$(printf '%s' "$dump" | jq -r '[.segments[] | select(.type=="crypt")][0].sector_size')"
want_keysize="$(printf '%s' "$dump" | jq -r '[.keyslots | to_entries[] | select(.key|test("^[0-9]+$")) | .value][0].key_size * 8')"
want_kdf="$(printf '%s' "$dump" | jq -r '[.keyslots | to_entries[] | select(.key|test("^[0-9]+$")) | .value][0].kdf.type')"
want_slots="$(printf '%s' "$dump" | jq -c '[.keyslots | keys[] | tonumber] | sort')"
info G11 "the real LUKS2 header: cipher $want_cipher, key $want_keysize bit, kdf $want_kdf, sector $want_ssize, slots $want_slots"
expect_eq G11 "cipher" "$want_cipher" "$(printf '%s' "$dev" | jq -r .cipher)"
expect_eq G11 "key size in bits" "$want_keysize" "$(printf '%s' "$dev" | jq -r .keySize)"
expect_eq G11 "KDF" "$want_kdf" "$(printf '%s' "$dev" | jq -r .pbkdf)"
expect_eq G11 "sector size" "$want_ssize" "$(printf '%s' "$dev" | jq -r .sectorSize)"
expect_eq G11 "key slots" "$want_slots" "$(printf '%s' "$dev" | jq -c '.keyslots | sort')"
# the values must be real ones, not the parser's fallbacks
case "$want_cipher" in unknown | "" | null) fail G11 "the real dump has no cipher: the check proves nothing" ;; esac
