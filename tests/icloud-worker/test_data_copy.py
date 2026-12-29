"""Copying the data of an app: everything about a file is kept, nothing in there is trusted, and no name is ever told."""

import json
import os
import shutil
import socket
import stat
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import data_copy

OLD = 1_600_000_000_123_456_789


class Data(unittest.TestCase):
    def setUp(self):
        self.base = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.base, True)
        self.src = self.base / "from"
        self.dst = self.base / "to"
        self.outside = self.base / "outside"
        for folder in (self.src, self.dst, self.outside):
            folder.mkdir()
        self.table = self.base / "mountinfo"
        self.table.write_text("")

    def run_mode(self, *argv):
        lines = []
        code = data_copy.main(
            list(argv),
            lines.append,
            str(self.src),
            str(self.dst),
            str(self.base),
            str(self.table),
        )
        return code, lines

    def ok(self, *argv):
        code, lines = self.run_mode(*argv)
        self.assertEqual((code, lines[-1]["event"]), (0, "done"), lines)
        return lines[-1]

    def refuses(self, why, *argv):
        code, lines = self.run_mode(*argv)
        self.assertEqual((code, lines[-1]), (1, {"event": "error", "code": why}))

    def moved(self):
        self.ok("copy")
        self.ok("compare")


class Copying(Data):
    def test_owner_rights_times_and_content(self):
        (self.src / "a" / "b").mkdir(parents=True)
        file = self.src / "a" / "b" / "file"
        file.write_bytes(os.urandom(3_000_000))
        file.chmod(0o4751)
        os.utime(file, ns=(OLD, OLD))
        (self.src / "a").chmod(0o1770)
        os.utime(self.src / "a", ns=(OLD, OLD))
        self.src.chmod(0o750)
        os.utime(self.src, ns=(OLD, OLD))
        self.moved()
        copied = self.dst / "a" / "b" / "file"
        self.assertEqual(copied.read_bytes(), file.read_bytes())
        self.assertEqual(stat.S_IMODE(copied.stat().st_mode), 0o4751)
        self.assertEqual(copied.stat().st_mtime_ns, OLD)
        self.assertEqual(stat.S_IMODE((self.dst / "a").stat().st_mode), 0o1770)
        self.assertEqual((self.dst / "a").stat().st_mtime_ns, OLD)
        self.assertEqual(stat.S_IMODE(self.dst.stat().st_mode), 0o750)
        self.assertEqual(self.dst.stat().st_mtime_ns, OLD)

    def test_the_new_folder_is_closed_until_everything_is_in_it(self):
        self.src.chmod(0o755)
        self.dst.chmod(0o755)
        (self.src / "sub").mkdir()
        for name in ("one", "sub/two"):
            (self.src / name).write_text("x")
        seen = set()
        real = os.pwrite

        def look(*args):
            seen.add(stat.S_IMODE(self.dst.stat().st_mode))
            return real(*args)

        with patch("data_copy.os.pwrite", look):
            self.ok("copy")
        self.assertEqual(seen, {0o700})
        self.assertEqual(stat.S_IMODE(self.dst.stat().st_mode), 0o755)

    def test_owners_go_by_number(self):
        (self.src / "file").write_text("x")
        given = []
        real = os.fstat

        class Other:
            def __init__(self, info):
                self.info = info

            def __getattr__(self, name):
                return {"st_uid": 999, "st_gid": 70}.get(name) or getattr(self.info, name)

        with (
            patch("data_copy.os.fchown", lambda fd, uid, gid: given.append((uid, gid))),
            patch("data_copy.os.fstat", lambda fd: Other(real(fd))),
        ):
            self.ok("copy")
        self.assertEqual(set(given), {(999, 70)})

    def test_hard_links_stay_one_file(self):
        (self.src / "one").write_text("same")
        (self.src / "sub").mkdir()
        os.link(self.src / "one", self.src / "sub" / "two")
        self.moved()
        self.assertEqual((self.dst / "one").stat().st_ino, (self.dst / "sub" / "two").stat().st_ino)

    def test_links_are_links_and_are_not_followed(self):
        secret = self.outside / "secret"
        secret.write_text("secret")
        (self.src / "file-link").symlink_to(secret)
        (self.src / "folder-link").symlink_to(self.outside)
        (self.src / "nowhere").symlink_to("../../etc/shadow")
        os.utime(self.src / "nowhere", ns=(OLD, OLD), follow_symlinks=False)
        self.moved()
        self.assertEqual(os.readlink(self.dst / "file-link"), str(secret))
        self.assertEqual(os.readlink(self.dst / "folder-link"), str(self.outside))
        self.assertEqual(os.readlink(self.dst / "nowhere"), "../../etc/shadow")
        self.assertEqual((self.dst / "nowhere").lstat().st_mtime_ns, OLD)
        self.assertEqual(secret.stat().st_nlink, 1)
        self.assertEqual(list(self.outside.iterdir()), [secret])

    def test_sparse_files_keep_their_holes(self):
        big = self.src / "disk.img"
        with big.open("wb") as file:
            file.truncate(200_000_000)
            file.seek(100_000_000)
            file.write(b"middle")
        self.moved()
        copied = (self.dst / "disk.img").stat()
        self.assertEqual(copied.st_size, 200_000_000)
        self.assertLess(copied.st_blocks * 512, 10_000_000)

    def test_attributes(self):
        file = self.src / "file"
        file.write_text("x")
        try:
            os.setxattr(file, "user.note", b"\x00\xffkept")
            os.setxattr(self.src, "user.top", b"t")
        except OSError:
            self.skipTest("no attributes on this file system")
        self.moved()
        self.assertEqual(os.getxattr(self.dst / "file", "user.note"), b"\x00\xffkept")
        self.assertEqual(os.getxattr(self.dst, "user.top"), b"t")
        os.setxattr(self.dst / "file", "user.note", b"other")
        self.refuses("different", "compare")

    def test_pipes_and_sockets(self):
        os.mkfifo(self.src / "pipe", 0o640)
        # (a socket's path has little room)
        here = os.getcwd()
        self.addCleanup(os.chdir, here)
        os.chdir(self.src)
        with socket.socket(socket.AF_UNIX) as sock:
            sock.bind("sock")
        self.moved()
        self.assertTrue(stat.S_ISFIFO((self.dst / "pipe").lstat().st_mode))
        self.assertEqual(stat.S_IMODE((self.dst / "pipe").lstat().st_mode), 0o640)
        self.assertTrue(stat.S_ISSOCK((self.dst / "sock").lstat().st_mode))

    def test_odd_names(self):
        for name in ("-rf", "line\nbreak", " ", "ü", os.fsdecode(b"\xff\xfe"), "a" * 255, "$(x)", "..."):
            (self.src / name).write_text(name if name.isprintable() else "x")
        self.moved()
        self.assertEqual(sorted(os.listdir(os.fsencode(self.src))), sorted(os.listdir(os.fsencode(self.dst))))

    def test_nothing_is_an_app_s_data_too(self):
        self.moved()
        self.assertEqual(self.ok("survey"), {"event": "done", "files": 0, "bytes": 0})


class Refusing(Data):
    def test_a_target_with_something_in_it(self):
        (self.dst / "there").write_text("x")
        self.refuses("target_not_empty", "copy")
        self.assertEqual((self.dst / "there").read_text(), "x")

    def test_a_link_in_the_place_of_the_target_or_the_source(self):
        (self.src / "file").write_text("x")
        self.dst.rmdir()
        self.dst.symlink_to(self.outside)
        self.refuses("filesystem", "copy")
        self.assertEqual(list(self.outside.iterdir()), [])

    def test_device_files(self):
        (self.src / "file").write_text("x")
        real = os.lstat

        def device(name, **how):
            info = real(name, **how)
            return os.stat_result((stat.S_IFBLK | 0o600, *tuple(info)[1:]))

        for mode in ("survey", "copy"):
            with patch("data_copy.os.lstat", device):
                self.refuses("device", mode)
        self.assertEqual(list(self.dst.iterdir()), [])

    def test_another_mount_inside(self):
        for at in (self.src, self.dst):
            self.table.write_text(f"36 1 8:1 / {at}/deep/er rw - ext4 /dev/x rw\n")
            self.refuses("other_mount", "copy")
        self.table.write_text(f"36 1 8:1 / {self.src} rw - ext4 /dev/x rw\n36 1 8:1 / {self.src}-beside rw - ext4 /dev/x rw\n")
        self.ok("copy")

    def test_a_folder_on_another_file_system(self):
        (self.src / "sub").mkdir()
        real = os.lstat

        class Far:
            def __init__(self, info):
                self.info = info

            def __getattr__(self, name):
                return -1 if name == "st_dev" else getattr(self.info, name)

        with patch("data_copy.os.lstat", lambda name, **how: Far(real(name, **how))):
            self.refuses("other_mount", "copy")

    def test_a_file_that_goes_while_it_is_counted(self):
        """The app may still run then. Once it is off, for the copy, nothing may go any more."""
        for name in ("a", "b", "c"):
            (self.src / name).write_text("12345")
        (self.src / "sub").mkdir()
        every = self.ok("survey")["files"]
        real = os.lstat

        def gone(name, **how):
            if os.path.basename(str(name)) == "b":
                raise FileNotFoundError(2, "gone")
            return real(name, **how)

        def swapped(name, **how):
            if os.path.basename(str(name)) == "sub":
                raise NotADirectoryError(20, "swapped")
            return real(name, **how)

        with patch("data_copy.os.lstat", gone):
            self.assertEqual(self.ok("survey")["files"], every - 1)
            code, lines = self.run_mode("copy")
            self.assertEqual((code, lines[-1]["event"]), (1, "error"))
        with patch("data_copy.os.lstat", swapped):
            self.assertEqual(self.ok("survey")["files"], every - 1)

    def test_a_folder_swapped_for_a_link_while_it_is_opened(self):
        (self.src / "sub").mkdir()
        (self.outside / "secret").write_text("x")
        real = os.lstat

        def swap(name, **how):
            info = real(name, **how)
            if name == "sub":
                (self.src / "sub").rmdir()
                (self.src / "sub").symlink_to(self.outside)
            return info

        with patch("data_copy.os.lstat", swap):
            self.refuses("filesystem", "copy")
        self.assertEqual(list(self.dst.rglob("secret")), [])

    def test_folders_without_end(self):
        fd = os.open(self.src, os.O_RDONLY)
        for _ in range(data_copy.MAX_DEPTH + 5):
            os.mkdir("d", dir_fd=fd)
            inner = os.open("d", os.O_RDONLY, dir_fd=fd)
            os.close(fd)
            fd = inner
        os.close(fd)
        self.refuses("too_deep", "survey")
        self.refuses("too_deep", "copy")

    def test_a_full_disk(self):
        (self.src / "file").write_text("x")
        with patch("data_copy.os.pwrite", side_effect=OSError(28, "No space left", "private-name")):
            self.refuses("no_space", "copy")

    def test_no_name_is_told(self):
        for name in ("private-name", "private-other"):
            (self.src / name).write_bytes(os.urandom(2_000_000))
        told = []
        with patch("data_copy.TELL_SECONDS", 0):
            for mode in ("survey", "copy", "compare"):
                told += self.run_mode(mode)[1]
            (self.dst / "private-name").unlink()
            told += self.run_mode("compare")[1]
            told += self.run_mode("copy")[1]
        self.assertIn("progress", {line["event"] for line in told})
        self.assertNotIn("private", json.dumps(told))


class Comparing(Data):
    def setUp(self):
        super().setUp()
        (self.src / "sub").mkdir()
        (self.src / "file").write_text("content")
        (self.src / "twin").write_text("twin")
        os.link(self.src / "twin", self.src / "sub" / "twin")
        (self.src / "link").symlink_to("file")
        self.moved()

    def differs(self):
        self.refuses("different", "compare")

    def test_one_byte(self):
        info = (self.dst / "file").stat()
        (self.dst / "file").write_text("contemt")
        os.utime(self.dst / "file", ns=(info.st_atime_ns, info.st_mtime_ns))
        self.differs()

    def test_a_file_more_or_less(self):
        info = self.dst.stat()
        (self.dst / "more").write_text("")
        os.utime(self.dst, ns=(info.st_atime_ns, info.st_mtime_ns))
        self.differs()
        (self.dst / "more").unlink()
        (self.dst / "file").unlink()
        os.utime(self.dst, ns=(info.st_atime_ns, info.st_mtime_ns))
        self.differs()

    def test_rights_times_links(self):
        (self.dst / "file").chmod(0o600)
        self.differs()

    def test_a_time(self):
        os.utime(self.dst / "file", ns=(OLD, OLD))
        self.differs()

    def test_a_link_to_somewhere_else(self):
        info = (self.dst / "link").lstat()
        (self.dst / "link").unlink()
        (self.dst / "link").symlink_to("twin")
        os.utime(self.dst / "link", ns=(info.st_atime_ns, info.st_mtime_ns), follow_symlinks=False)
        top = self.src.stat()
        os.utime(self.dst, ns=(top.st_atime_ns, top.st_mtime_ns))
        self.differs()

    def test_a_hard_link_that_is_a_file_of_its_own(self):
        twin = self.dst / "sub" / "twin"
        info = twin.stat()
        twin.unlink()
        twin.write_text("twin")
        os.utime(twin, ns=(info.st_atime_ns, info.st_mtime_ns))
        sub = (self.src / "sub").stat()
        os.utime(self.dst / "sub", ns=(sub.st_atime_ns, sub.st_mtime_ns))
        self.differs()


class Removing(Data):
    def test_a_copy_goes_and_nothing_beside_it(self):
        (self.outside / "kept").write_text("x")
        (self.dst / "sub").mkdir()
        (self.dst / "sub" / "link").symlink_to(self.outside)
        self.ok("remove", "to")
        self.assertFalse(self.dst.exists())
        self.assertTrue((self.outside / "kept").exists())
        self.ok("remove", "to")

    def test_only_a_name_of_a_folder(self):
        (self.base / "link").symlink_to(self.outside)
        for name in ("link", "mountinfo"):
            self.refuses("not_a_folder", "remove", name)
        for name in ("", ".", "..", "a/b", "../outside"):
            self.refuses("bad_name", "remove", name)
        self.assertTrue(self.outside.exists())
        self.refuses("bad_mode", "erase")


if __name__ == "__main__":
    unittest.main()
