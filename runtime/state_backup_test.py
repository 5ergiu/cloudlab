import unittest

from runtime.state_backup import MOUNT, REPOSITORY, VOLUME_UUID, require_repository


class StateBackupDestinationTest(unittest.TestCase):
    def test_expected_volume_returns_repository(self):
        info = {"MountPoint": MOUNT, "VolumeUUID": VOLUME_UUID}
        self.assertEqual(require_repository(lambda _: info), REPOSITORY)

    def test_missing_or_different_volume_is_refused(self):
        for info in (None, {"MountPoint": MOUNT, "VolumeUUID": "OTHER"},
                     {"MountPoint": "/", "VolumeUUID": VOLUME_UUID}):
            with self.subTest(info=info), self.assertRaises(RuntimeError):
                require_repository(lambda _: info)


if __name__ == "__main__":
    unittest.main()
