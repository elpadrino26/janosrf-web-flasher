import json
import tempfile
import unittest
from pathlib import Path

import publish_test_release as release


SNAPSHOT = Path("/tmp/janos-r2-all")


class TestPublishTestRelease(unittest.TestCase):
    def test_existing_records_match_public_release(self):
        if not SNAPSHOT.is_dir():
            self.skipTest("local R2 snapshot is unavailable")
        expected = release.sha((release.LIC / "keystore_plaintext.bin").read_bytes())
        with tempfile.TemporaryDirectory() as temporary:
            for path in SNAPSHOT.glob("*.json"):
                record = json.loads(path.read_text())
                self.assertEqual(
                    release.verify_record(path.name, record, Path(temporary), expected),
                    release.OLD_RELEASE,
                )

    def test_staged_images_and_updated_records(self):
        images = release.load_sources()
        version = release.version_for(images)
        with tempfile.TemporaryDirectory() as temporary:
            state = Path(temporary)
            staging = release.stage_public(
                state, state / "run", {release.OLD_RELEASE}, version, images
            )
            for profile, files in images.items():
                for name, data in files.items():
                    self.assertEqual((staging / "releases" / version / profile / name).read_bytes(), data)
                old = staging / "releases" / release.OLD_RELEASE
                self.assertEqual(
                    release.image_hashes(release.read_public(old, profile)),
                    release.image_hashes(release.read_public(
                        release.LIC / "releases" / release.OLD_RELEASE / "images", profile
                    )),
                )
            if SNAPSHOT.is_dir():
                path = next(SNAPSHOT.glob("*.json"))
                original = json.loads(path.read_text())
                hashes = {profile: release.image_hashes(files) for profile, files in images.items()}
                changed = release.updated_record(original, version, hashes)
                self.assertEqual(changed["proofKey"], original["proofKey"])
                self.assertEqual(changed["blob"], original["blob"])
                self.assertEqual(changed["release"]["blobHash"], original["release"]["blobHash"])
                self.assertEqual(changed["release"]["keystoreSha256"],
                                 original["release"]["keystoreSha256"])
                self.assertEqual(changed["release"]["images"], hashes)


if __name__ == "__main__":
    unittest.main()
