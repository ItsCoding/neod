#!/bin/sh
# A stand-in for the Trivy binary in the end-to-end specs (the server is pointed at it with NEO_TRIVY_BIN). It answers what
# neo asks for and nothing else:
#   --version            a database built just now
#   rootfs               one Debian package with one critical finding that has a fix (what the mock Debian VM has waiting)
#   image ...            an image without findings (the database downloads just succeed)
case "$*" in
*--version*)
	now=$(date -u +%Y-%m-%dT%H:%M:%SZ)
	printf '{"Version":"0.76.2","VulnerabilityDB":{"Version":2,"UpdatedAt":"%s","DownloadedAt":"%s"}}\n' "$now" "$now"
	;;
rootfs*)
	cat <<'JSON'
{
	"SchemaVersion": 2,
	"ArtifactType": "filesystem",
	"Metadata": { "OS": { "Family": "debian", "Name": "13" } },
	"Results": [
		{
			"Target": "scan (debian 13)",
			"Class": "os-pkgs",
			"Type": "debian",
			"Packages": [
				{ "ID": "libssl3t64@3.5.1-1", "Name": "libssl3t64", "Version": "3.5.1-1" },
				{ "ID": "base-files@13.8", "Name": "base-files", "Version": "13.8" }
			],
			"Vulnerabilities": [
				{
					"VulnerabilityID": "CVE-2026-1111",
					"PkgName": "libssl3t64",
					"InstalledVersion": "3.5.1-1",
					"FixedVersion": "3.5.1-1+deb13u1",
					"Status": "fixed",
					"PrimaryURL": "https://avd.aquasec.com/nvd/cve-2026-1111",
					"Title": "openssl: heap overflow while parsing a certificate",
					"Description": "A crafted certificate overflows a heap buffer when it is parsed.",
					"Severity": "CRITICAL",
					"CVSS": { "nvd": { "V3Vector": "CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H", "V3Score": 9.8 } },
					"References": ["https://security-tracker.debian.org/tracker/CVE-2026-1111"]
				}
			]
		}
	]
}
JSON
	;;
image*)
	case "$*" in
	*--download-db-only* | *--download-java-db-only*) ;;
	*) printf '{"SchemaVersion":2,"ArtifactType":"container_image","Results":[]}\n' ;;
	esac
	;;
esac
