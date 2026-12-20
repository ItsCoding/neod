# shellcheck shell=bash disable=SC2034
# Stage 71: Trivy, the vulnerability scanner of the Maintenance app. One pinned release (install/trivy.sha256): the Linux
# tarball is downloaded, its SHA-256 is checked with `sha256sum -c` before anything is unpacked (a mismatch stops the
# installer), and only the file `trivy` of it is installed, as /usr/local/lib/neo/trivy (root:root 0755: neo can run it, not
# change it). Nothing else updates Trivy; a neo release bumps the pin.
#
# neo runs the binary as itself, offline: its vulnerability database lives in /var/lib/neo/trivy (0750 neo) and the scratch
# folders of a scan in /var/lib/neo/tmp (0700 neo). The daily database update is the only call to the network, and neo makes it.
#
# Safe to run again: a binary that already reports the pinned version is not downloaded again, and a downloaded one replaces
# the installed file only when `cmp` says they differ. A download that fails (no network) only warns: the Maintenance app
# then says "Scanner not installed; run the installer". A wrong digest never does that: it stops here.

# The pinned version: the "# version X" line of the digest file.
trivy_pinned_version() {
	awk '$1 == "#" && $2 == "version" { print $3 }' "$HERE/trivy.sha256"
}

# The tarball's name for this machine's dpkg architecture (the names of the release assets).
trivy_asset_name() {
	local version="$1" arch="$2" suffix
	case "$arch" in
		amd64) suffix=Linux-64bit ;;
		arm64) suffix=Linux-ARM64 ;;
		*) return 1 ;;
	esac
	printf 'trivy_%s_%s.tar.gz' "$version" "$suffix"
}

# trivy_fetch_verified <version> <asset> <dir>: downloads the asset into <dir> and checks it against the pinned digest.
# Returns 1 when the download fails (the caller warns), dies when the digest is wrong or missing.
trivy_fetch_verified() {
	local version="$1" asset="$2" dir="$3" want
	want="$(awk -v f="$asset" '$2 == f { print $1 }' "$HERE/trivy.sha256")"
	[[ "$want" =~ ^[0-9a-f]{64}$ ]] || die "install/trivy.sha256 has no digest for $asset"
	if ! curl -fsSL --proto '=https' --tlsv1.2 --retry 3 --max-time 900 -o "$dir/$asset" \
		"https://github.com/aquasecurity/trivy/releases/download/v$version/$asset"; then
		return 1
	fi
	printf '%s  %s\n' "$want" "$asset" >"$dir/$asset.sha256"
	if ! (cd "$dir" && sha256sum -c --status "$asset.sha256"); then
		die "$asset does not match its pinned SHA-256 in install/trivy.sha256; nothing was installed"
	fi
}

trivy_install() {
	local changed=0 version arch asset tmpdir have

	version="$(trivy_pinned_version)"
	[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || die "install/trivy.sha256 has no '# version X.Y.Z' line"
	arch="$(dpkg --print-architecture)"
	if ! asset="$(trivy_asset_name "$version" "$arch")"; then
		warn "Trivy has no build for $arch; the vulnerability scan stays off"
		return 0
	fi

	have=''
	if [ -x "$NEO_TRIVY_BIN" ]; then
		have="$("$NEO_TRIVY_BIN" --version 2>/dev/null | awk '$1 == "Version:" { print $2; exit }' || true)"
	fi

	if [ "$have" != "$version" ]; then
		# A fresh mktemp -d under a root-only parent: no other user can plant a link or win a race.
		install -d -m 0700 -o root -g root /var/cache/neo-install
		rm -rf /var/cache/neo-install/trivy.*
		tmpdir="$(mktemp -d /var/cache/neo-install/trivy.XXXXXX)"
		log "downloading Trivy $version"
		if trivy_fetch_verified "$version" "$asset" "$tmpdir"; then
			# Only the one file is unpacked, into the same empty directory.
			tar -xzf "$tmpdir/$asset" -C "$tmpdir" trivy
			[ -f "$tmpdir/trivy" ] || { rm -rf "$tmpdir"; die "$asset has no file named trivy"; }
			install -d -m 0755 -o root -g root /usr/local/lib/neo
			if ! cmp -s "$tmpdir/trivy" "$NEO_TRIVY_BIN"; then
				install -m 0755 -o root -g root "$tmpdir/trivy" "$NEO_TRIVY_BIN.new"
				mv -f "$NEO_TRIVY_BIN.new" "$NEO_TRIVY_BIN"
				changed=1
				log "installed Trivy $version"
			fi
		else
			warn "could not download Trivy $version; run the installer again when the network is back (the Maintenance app says 'Scanner not installed' until then)"
		fi
		rm -rf "$tmpdir"
	fi

	# ---- directories (the owner and mode are set on every run) ----
	install -d -m 0750 -o "$NEO_USER" -g "$NEO_USER" "$NEO_TRIVY_CACHE"
	install -d -m 0700 -o "$NEO_USER" -g "$NEO_USER" "$NEO_TMP"

	if [ "$changed" -eq 0 ]; then
		log "trivy: no change"
	fi
}

# The test sources this file for its functions only.
if [ -z "${NEO_TRIVY_STAGE_FUNCTIONS_ONLY:-}" ]; then
	trivy_install
fi
