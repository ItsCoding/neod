// The keys the makers of the ready systems sign their checksum files with, read from the key files they publish on 2026-12-29 and compared
// with the fingerprints on their pages. Fixed in the code: a key that came with the files it is to prove would prove nothing. When a
// maker changes its key, a release of neod has to bring the new one.

export interface MakerKey {
	/** The OpenPGP fingerprint, as the maker writes it. */
	fingerprint: string;
	/** When the key was made (in seconds); part of what the fingerprint is the hash of. */
	createdAt: number;
	pem: string;
}

const pem = (base64: string): string =>
	`-----BEGIN PUBLIC KEY-----\n${base64.trim().replace(/\t/g, "")}\n-----END PUBLIC KEY-----\n`;

/** "UEC Image Automatic Signing Key", RSA 4096, https://cloud-images.ubuntu.com */
export const UBUNTU: MakerKey = {
	fingerprint: "D2EB44626FDDC30B513D5BB71A5D6C4C7DB87C81",
	createdAt: 1253058869,
	pem: pem(`
MIICIjANBgkqhkiG9w0BAQEFAAOCAg8AMIICCgKCAgEAvFdNSRn3mFVZcJXK9HZsBfJ/lnv5W8cA
K40f4GZR+/zCRGZwC0B1Kw06Q90pH27I0IHjbfHktycs6HNq97dp6LOK1zx+JCMwL7arJc+jbOGW
I6B1ZFQtqFfL2G8REft/5Q401lSCO6JrQ1b6h990JamGfPm0G7NtZWW9kTiSEAoh9GM2qmEdCNkh
MpAS/O91dMoHclv5gjMJ4l0y1MhgFFeP9vDTs8P+ixryRJSXuFKsEMZf2l7TyCYz5GvCwPPpw4uf
7ulhIA1oAYSxB70BtQTXbbZt1go27uM0t5jXzQYnU2pmXzmjCVGVWMYTgeZDUKskeHmKhSv1Pt9O
Xi62dOaHGnbJnEFpB0FW4LfoOMshTZeejeQIq5BY1bXwK5FCXyDRoCe4JEnsqkyStuH9977CKT8E
UOXhZ+x+D8BnND4spu92CyZ5UfeCzRBtHHjie7ta/lrmnrCI/pSiGbBv60S3+23rGjAgrT3IplYB
AJgaCHaU6XT92mueMP3b30sFuO5hmNeBuTwZP9DA8tmORznl2rd0V6RmWRYe828EkPd0YWB92zTz
XeZTLt2UZGF9fRVsaCwouZceCt35WIYqJWeYuCsSQqBkaG7Co5u+F79kJbwl2MgJOQZwEArLuYSm
dbDoUAAwnCs9WW4PCUXN75npWif1Rbx087OISU1LzqMCAwEAAQ==
`),
};

/** "AlmaLinux OS 9", RSA 4096, https://almalinux.org/security */
export const ALMALINUX_9: MakerKey = {
	fingerprint: "BF18AC2876178908D6E71267D36CB86CB86B3716",
	createdAt: 1642503977,
	pem: pem(`
MIICIjANBgkqhkiG9w0BAQEFAAOCAg8AMIICCgKCAgEAriHKnDWE5rtqufFyOTUWaMHSRgMcbPuh
MV+6rGuL2z6ekre5QSZi6cH+aenMyAYSy+G/BO8yabue7VQ6OxI8Oh7+fOK2yPL8O6ZzE3ul1BYT
Ey/BU5cgJp/MQCJXMjPks7IZ8QHOW/BNKf3oDKJ69ydUJ7zEn4sTEOfRq5i1cnnHu1b9yeH0RIep
N9ZIO3kHRJM0UIUXTtissVmC0dAOoWl0l1WogToxRe4lLO2p5SUn3g9xTmnz6tCMfKFovplHOLcZ
AATHbBqXZBPzBzsDfdBQfBBuV1a3b93ppt8syjDM2+d2HY3H9H6LyHkZaEMpffgq1Qp5AYxXCBQW
WXXbAeN5DO3k35ZgEPrWpzmfDigUTzLZiOem/75N9aMx1KEk/zZo2xCObbvkGArhUmfvpgtOqiYN
AZMPNtQ0wLDOysp7o+ytn1lkI5Qy/WbBYny6g10cpi/rJ+oNeNoR0DmuSkh7U+3AHK5ui+PIBC93
z57VUjlPxwZU5zg4kkkyLCETQO5AZG0j98FqGAtSUD5jWG1LWe72trlzW/XRk9pOwHtOOuVjQ8Kk
UCQ8bK+ky2BabYviUWjqUjDXJV8+JEUj9ut2OGc0L5DBoEoMKoOyVNNFGoZNqSk5SQAPAImjAXUo
ZaP0F7y9vS8oNGOZJathwjc4iQ7qVoV7aOY+aY4sa6cCAwEAAQ==
`),
};

/** "Rocky Enterprise Software Foundation - Release key 2022", RSA 4096, https://rockylinux.org/resources/gpg-key-info */
export const ROCKY_9: MakerKey = {
	fingerprint: "21CB256AE16FC54C6E652949702D426D350D275D",
	createdAt: 1652115019,
	pem: pem(`
MIICIjANBgkqhkiG9w0BAQEFAAOCAg8AMIICCgKCAgEAxfy87LJu7q8levlRwIC9+pJcglXB8L8f
QZPOdywTrh1RGVrJnpGyRd30Bu4u4HwihrleV1tecSDU6HuHwU4WbXhic4m6EmUaZBENs95WHG4N
+F+/nXKPN95ZATYM9b+kDuz5gHWP8e+kOh8dCfcoiVnfuI/r0YuIW1roeuL1LU3e6z8JPNMt4OKC
tWE9DUdF5v0FDvb1ppEk1X5UOsvNh4RyFKxvtb0J0jq1mgtDtZalCNzbqG+o0wEQpm2j7Ivl1UJw
W7Jzz6uk25cHPjWCUqo+XfZ09LhF0+2aL4+CXuaFlRV6fT9TlpG6Ns+V5Co6HqGzP8ygxEiUe/If
mEADfSDihYy/7vxs65NaBIAcggAVzl/h+YX7nK6uVN223CsuHubWIJ52caqRC793zf9pfImZJxxI
eWmDU+Vl1R6Q//LtqzJsJiPWExDLnhLZlctGVd6KVMzpQvt2VMI5rwCbXXycnlVv1TMtx8NyIdBY
o/dazutd1e5+9oIFZSYl9uY2Mk+AF5WhnwDjJ3STVYAabNEQKzgWLCUT573x5S4uXH41Xe72MUIR
l/Tg2Lr8if61u9HTFYpHko5QQyktPLb3ajoLYmMuMobWOIo0AvQZghPR/YDsVBTdve4i4pgMa9BF
bBA/enz/ek2wxiC1rHybsQL6KpqZBJb/Cfj9fxe7aNkCAwEAAQ==
`),
};
