import unittest

from runtime.state_backup import require_repository

MOUNT = "/Volumes/ExampleBackup"
VOLUME_UUID = "11111111-2222-4333-8444-555555555555"
REPOSITORY = MOUNT + "/.cloudlab-state-backup"


def binding():
    return MOUNT, VOLUME_UUID


class StateBackupDestinationTest(unittest.TestCase):
    def test_expected_volume_returns_repository(self):
        info = {"MountPoint": MOUNT, "VolumeUUID": VOLUME_UUID}
        self.assertEqual(require_repository(lambda _: info, binding), REPOSITORY)

    def test_missing_or_different_volume_is_refused(self):
        for info in (None, {"MountPoint": MOUNT, "VolumeUUID": "OTHER"},
                     {"MountPoint": "/", "VolumeUUID": VOLUME_UUID}):
            with self.subTest(info=info), self.assertRaises(RuntimeError):
                require_repository(lambda _: info, binding)


if __name__ == "__main__":
    unittest.main()
