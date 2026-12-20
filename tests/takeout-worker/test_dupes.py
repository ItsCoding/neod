import unittest

import audit
import dupes
from test_audit import NOW, Case


class Dupes(Case):
    def occur(self, sha, name, folder=""):
        """Another place the same file was in."""
        self.occurrence += 1
        self.conn.execute(
            "INSERT INTO occurrence(id, file_sha256, part_id, entry_name, folder, name) VALUES(?,?,1,'x',?,?)", (self.occurrence, sha, folder, name)
        )

    def trust(self, asset_id, sha, confidence):
        """The asset matched a Google photo whose date has this confidence."""
        self.conn.execute("INSERT OR IGNORE INTO match(file_sha256, asset_id, rule, ambiguous) VALUES(?,?,1,0)", (sha, asset_id))
        self.conn.execute(
            "INSERT INTO best(file_sha256, date, source, confidence, conflict) VALUES(?,?,?,?,0)", (sha, 1_500_000_000, "google", confidence)
        )

    def groups(self, scope):
        return self.conn.execute("SELECT id, sha256, size, members FROM dupe_group WHERE scope=? ORDER BY sha256", (scope,)).fetchall()

    def members(self, group_id):
        return self.conn.execute("SELECT ord, side, name, folder, asset_key FROM dupe_member WHERE group_id=? ORDER BY ord", (group_id,)).fetchall()

    def test_the_same_name_in_a_year_folder_and_an_album_is_one_file_in_two_places(self):
        self.google("aa", "IMG_1.JPG")
        self.occur("aa", "IMG_1.JPG", "Trip 2019")
        self.conn.commit()
        dupes.build(self.conn, NOW)
        self.assertEqual(self.groups("takeout"), [])

    def test_the_same_bytes_under_two_names_are_a_group_with_a_member_per_name(self):
        self.google("aa", "IMG_1.JPG", size=123)
        self.occur("aa", "IMG_1 copy.JPG", "Photos from 2019")
        self.occur("aa", "IMG_1.JPG", "Trip 2019")
        dupes.build(self.conn, NOW)
        [(group_id, sha, size, count)] = self.groups("takeout")
        self.assertEqual((sha, size, count), ("aa", 123, 2))
        self.assertEqual([(m[0], m[1], m[2]) for m in self.members(group_id)], [(0, "google", "IMG_1 copy.JPG"), (1, "google", "IMG_1.JPG")])

    def test_a_json_is_never_a_duplicate(self):
        self.lonely("one")
        self.occur("json-one", "other.json")
        dupes.build(self.conn, NOW)
        self.assertEqual(self.groups("takeout"), [])

    def test_two_icloud_assets_with_one_hash_are_a_group_and_the_most_trusted_date_comes_first(self):
        older = self.asset("A-older", "IMG_1.JPG", sha="aa", created=1_500_000_000)
        newer = self.asset("B-newer", "IMG_1 2.JPG", sha="aa", created=1_600_000_000)
        self.asset("C-other", "IMG_9.JPG", sha="bb")
        # the newer one matched a Google photo with a date of high confidence: it is the one Immich shows
        self.google("gg", "g.jpg")
        self.trust(newer, "gg", "high")
        dupes.build(self.conn, NOW)
        [(group_id, sha, size, count)] = self.groups("icloud")
        self.assertEqual((sha, count), ("aa", 2))
        self.assertEqual([(m[0], m[4]) for m in self.members(group_id)], [(0, "B-newer"), (1, "A-older")])
        self.assertIsNotNone(older)

    def test_without_trust_the_oldest_apple_date_comes_first_then_the_key(self):
        self.asset("K2", "a.JPG", sha="aa", created=1_500_000_000)
        self.asset("K1", "b.JPG", sha="aa", created=1_500_000_000)
        self.asset("K0", "c.JPG", sha="aa", created=1_400_000_000)
        dupes.build(self.conn, NOW)
        [(group_id, *_)] = self.groups("icloud")
        self.assertEqual([m[4] for m in self.members(group_id)], ["K0", "K1", "K2"])

    def test_a_google_file_that_is_an_icloud_original_is_listed_across_and_nowhere_else(self):
        self.asset("A", "IMG_1.JPG", sha="aa")
        self.google("aa", "IMG_1.JPG")
        self.google("bb", "only-google.jpg")
        dupes.build(self.conn, NOW)
        self.assertEqual(self.groups("takeout"), [])
        self.assertEqual(self.groups("icloud"), [])
        [(group_id, sha, size, count)] = self.groups("across")
        self.assertEqual((sha, count), ("aa", 2))
        self.assertEqual([(m[1], m[2]) for m in self.members(group_id)], [("icloud", "IMG_1.JPG"), ("google", "IMG_1.JPG")])

    def test_a_group_keeps_a_few_members_and_says_how_many_there_are(self):
        for n in range(dupes.MEMBER_CAP + 10):
            self.asset(f"K{n:03d}", f"{n}.JPG", sha="aa")
        dupes.build(self.conn, NOW)
        [(group_id, _, _, count)] = self.groups("icloud")
        self.assertEqual(count, dupes.MEMBER_CAP + 10)
        self.assertEqual(len(self.members(group_id)), dupes.MEMBER_CAP)

    def test_the_groups_are_rebuilt_and_the_summary_counts_extra_files(self):
        self.asset("A", "a.JPG", sha="aa")
        self.asset("B", "b.JPG", sha="aa")
        self.asset("C", "c.JPG", sha="aa")
        self.assertEqual(dupes.build(self.conn, NOW)["icloud"], [1, 2])
        self.conn.execute("DELETE FROM icloud_asset WHERE asset_key='C'")
        self.assertEqual(dupes.build(self.conn, NOW + 5)["icloud"], [1, 1])
        self.assertEqual(self.conn.execute("SELECT count(*) FROM dupe_group").fetchone()[0], 1)
        self.assertEqual(self.conn.execute("SELECT value FROM dupe_meta WHERE key='built_at'").fetchone()[0], str((NOW + 5) * 1000))

    # M4 review m-4: what says which report a stacking run was asked for is different for every build
    def test_every_build_has_its_own_stamp_even_in_one_second_or_with_the_clock_set_back(self):
        stamps = []
        for now in (NOW, NOW, NOW - 3600, NOW + 5):
            dupes.build(self.conn, now)
            stamps.append(int(self.conn.execute("SELECT value FROM dupe_meta WHERE key='built_at'").fetchone()[0]))
        self.assertEqual(len(set(stamps)), 4)
        self.assertEqual(stamps, sorted(stamps))
        self.assertEqual(stamps[0], NOW * 1000)

    def test_a_build_that_fails_leaves_the_groups_of_the_audit_before(self):
        self.asset("A", "a.JPG", sha="aa")
        self.asset("B", "b.JPG", sha="aa")
        dupes.build(self.conn, NOW)
        self.conn.execute("DROP TABLE dupe_meta")
        with self.assertRaises(Exception):
            dupes.build(self.conn, NOW)
        self.assertEqual(len(self.groups("icloud")), 1)
        self.assertFalse(self.conn.in_transaction)

    def test_the_audit_builds_them_without_an_icloud_archive_for_the_takeout_alone(self):
        self.google("aa", "IMG_1.JPG")
        self.occur("aa", "IMG_2.JPG", "Trip")
        audit.build(self.conn, zone="UTC", now=NOW, icloud_root=None, digest=None, copying=False, counts={})
        self.assertEqual(len(self.groups("takeout")), 1)
        self.assertEqual(self.groups("icloud"), [])
        self.assertEqual(self.groups("across"), [])


if __name__ == "__main__":
    unittest.main()
