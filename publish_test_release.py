#!/usr/bin/env python3
"""Publish the four current firmware profiles to the test Pages/R2 updater.

Existing R2 records are the source of license blobs and proof keys. This script
only changes their release version and public image hashes.
"""

from __future__ import annotations

import argparse
import base64
import copy
import datetime as dt
import hashlib
import hmac
import json
import os
import re
import shutil
import subprocess
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path


ROOT = Path(__file__).resolve().parent
LIC = Path("/Users/jan/kod/thin/janos_subghz_lib/tools/licensing")
OLD_RELEASE = "keystore-164-20261201-r2"
SOURCES = {
    "monster-c5": Path("/Users/jan/kod/thin/projectZero_thin/ESP32C5/binaries-esp32c5"),
    "mugger-waveshare-c5": Path("/Users/jan/kod/Mugger/waveshare-c5-minikit"),
    "mugger-xiao-c5": Path("/Users/jan/kod/Mugger/xiaoc5"),
    "mugger-xiao-c6": Path("/Users/jan/kod/Mugger/xiaoc6"),
}
PUBLIC_NAMES = ("bootloader.bin", "partition-table.bin", "app.bin")
SITE_FILES = (
    "index.html", "advanced.html", "update-config.mjs", "update-protocol.mjs",
    "device-update.mjs", "esptool.bundle.mjs", "esptool.LICENSE",
)
BUCKET = "janos-private-updates-test"
PROJECT = "janos-flasher-test"
SITE = "https://janos-flasher-test.pages.dev"
API = "https://janos-update-test.janosrf.workers.dev"
ACCOUNT_ID = "ed225eb1a5d4371ce2a007793b910a29"
KEY_RE = re.compile(r"^[0-9A-F]{12}-[0-9a-f]{16}\.json$")
HASH_RE = re.compile(r"^[a-f0-9]{64}$")


def sha(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def md5(data: bytes) -> str:
    return hashlib.md5(data).hexdigest()


def save_json(path: Path, value: object) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(value, indent=2, sort_keys=True) + "\n")
    path.chmod(0o600)


def run(command: list[str], *, env: dict[str, str] | None = None) -> str:
    result = subprocess.run(command, cwd=ROOT, env=env, text=True, capture_output=True)
    if result.returncode:
        detail = (result.stderr or result.stdout).strip()
        raise RuntimeError(f"Command failed ({result.returncode}): {' '.join(command[:5])}\n{detail[-2500:]}")
    return result.stdout + result.stderr


def image_hashes(files: dict[str, bytes]) -> dict[str, str]:
    return {
        "bootloaderHash": sha(files["bootloader.bin"]),
        "bootloaderMd5": md5(files["bootloader.bin"]),
        "tableHash": sha(files["partition-table.bin"]),
        "tableMd5": md5(files["partition-table.bin"]),
        "imageHash": sha(files["app.bin"]),
        "imageMd5": md5(files["app.bin"]),
    }


def load_sources() -> dict[str, dict[str, bytes]]:
    sys.path.insert(0, str(LIC))
    import universal_flasher as flasher  # noqa: PLC0415

    images = {}
    for profile, source in SOURCES.items():
        metadata, raw_files = flasher.validate_image_set(profile, source)
        images[profile] = dict(zip(metadata["files"], raw_files, strict=True))
        print(f"  {profile}: OK, app {len(images[profile]['app.bin'])} B")
    return images


def version_for(images: dict[str, dict[str, bytes]]) -> str:
    digest = hashlib.sha256()
    for profile in sorted(images):
        for name in PUBLIC_NAMES:
            digest.update(profile.encode() + b"\0" + name.encode() + b"\0")
            digest.update(bytes.fromhex(sha(images[profile][name])))
    day = dt.datetime.now(dt.timezone.utc).strftime("%Y%m%d")
    return f"web-{day}-{digest.hexdigest()[:12]}"


def record_keys(state: Path, seed: Path) -> list[str]:
    inventory = state / "record-keys.json"
    if inventory.exists():
        keys = json.loads(inventory.read_text())
    else:
        keys = sorted(path.name for path in seed.glob("*.json"))
        if not keys:
            raise RuntimeError(f"No record-key inventory. Supply --record-keys-dir (initial snapshot: {seed}).")
        save_json(inventory, keys)
        print(f"  initialized key inventory from {seed}")
    if not isinstance(keys, list) or not keys or len(set(keys)) != len(keys) or any(
        not isinstance(key, str) or not KEY_RE.fullmatch(key) for key in keys
    ):
        raise RuntimeError("Invalid R2 key inventory")
    return sorted(keys)


def verify_inventory(keys: list[str]) -> None:
    sys.path.insert(0, str(LIC))
    import universal_flasher as flasher  # noqa: PLC0415

    entries, _ = flasher.license_entries(LIC / "licenses.json", None)
    required = {key.replace(":", "-") + ".json" for key in entries}
    missing = required - set(keys)
    if missing:
        raise RuntimeError(f"R2 key inventory is missing {len(missing)} licensed devices")
    print(f"  {len(keys)} R2 keys ({len(keys) - len(required)} extra signature variants)")


def wrangler_path() -> str:
    local = ROOT / "worker/node_modules/.bin/wrangler"
    if local.exists():
        return str(local)
    found = shutil.which("wrangler")
    if found:
        return found
    raise RuntimeError("Wrangler is missing; run npm ci in worker/")


def wrangler_env(state: Path) -> dict[str, str]:
    env = os.environ.copy()
    env["CLOUDFLARE_ACCOUNT_ID"] = ACCOUNT_ID
    env["WRANGLER_SEND_METRICS"] = "false"
    env["WRANGLER_LOG_PATH"] = str(state / "wrangler.log")
    return env


def remote_record(wrangler: str, env: dict[str, str], key: str, target: Path) -> dict:
    target.parent.mkdir(parents=True, exist_ok=True)
    run([wrangler, "r2", "object", "get", f"{BUCKET}/devices/{key}",
         "--remote", "--file", str(target)], env=env)
    return json.loads(target.read_text())


def public_dir(state: Path, version: str) -> Path:
    archived = state / "public-releases" / version
    if archived.is_dir():
        return archived
    initial = LIC / "releases" / version / "images"
    if initial.is_dir():
        return initial
    raise RuntimeError(f"Missing local public images for existing version {version}")


def read_public(path: Path, profile: str) -> dict[str, bytes]:
    return {name: (path / profile / name).read_bytes() for name in PUBLIC_NAMES}


def verify_record(key: str, record: dict, state: Path, keystore_hash: str) -> str:
    if key != f"{record.get('mac')}-{record.get('signatureId')}.json":
        raise RuntimeError(f"R2 identity mismatch: {key}")
    if not HASH_RE.fullmatch(record.get("proofKey", "")):
        raise RuntimeError(f"Invalid proof key: {key}")
    release = record["release"]
    version = release["version"]
    blob = base64.b64decode(record["blob"], validate=True)
    if sha(blob) != release["blobHash"] or md5(blob + b"\xff" * ((-len(blob)) % 4)) != release["blobMd5"]:
        raise RuntimeError(f"Invalid blob hash: {key}")
    if release["keystoreSha256"] != keystore_hash:
        raise RuntimeError(f"Keystore changed for {key}; full release rebuild required")
    root = public_dir(state, version)
    for profile in SOURCES:
        if release["images"][profile] != image_hashes(read_public(root, profile)):
            raise RuntimeError(f"Existing public image hashes differ for {key}, {profile}")
    return version


def updated_record(record: dict, version: str, hashes: dict[str, dict[str, str]]) -> dict:
    result = copy.deepcopy(record)
    result["release"]["version"] = version
    result["release"]["images"] = hashes
    return result


def stage_public(state: Path, run_dir: Path, versions: set[str], version: str,
                 images: dict[str, dict[str, bytes]]) -> Path:
    staging = run_dir / "pages"
    staging.mkdir(parents=True, exist_ok=True)
    for name in SITE_FILES:
        shutil.copy2(ROOT / name, staging / name)
    for prior in versions:
        dest = staging / "releases" / prior
        if prior == version:
            continue
        shutil.copytree(public_dir(state, prior), dest, dirs_exist_ok=True)
    new_release = staging / "releases" / version
    for profile, files in images.items():
        folder = new_release / profile
        folder.mkdir(parents=True, exist_ok=True)
        for name, data in files.items():
            (folder / name).write_bytes(data)
    archived = state / "public-releases" / version
    if archived.exists():
        for profile in SOURCES:
            if read_public(archived, profile) != images[profile]:
                raise RuntimeError(f"Version collision with existing archive: {version}")
    else:
        shutil.copytree(new_release, archived)
    return staging


def http_bytes(url: str, *, origin: str | None = None) -> tuple[int, bytes, dict]:
    # Cloudflare rejects Python-urllib's default User-Agent with error 1010.
    headers = {"User-Agent": "Mozilla/5.0 (compatible; JanosRFReleaseCheck/1.0)"}
    if origin:
        headers["Origin"] = origin
    request = urllib.request.Request(url, headers=headers,
                                     method="OPTIONS" if origin else "GET")
    try:
        with urllib.request.urlopen(request, timeout=20) as response:
            return response.status, response.read(), dict(response.headers)
    except urllib.error.HTTPError as error:
        return error.code, error.read(), dict(error.headers)


def api_json(path: str, body: dict) -> tuple[int, dict]:
    request = urllib.request.Request(
        API + path,
        data=json.dumps(body).encode(),
        headers={
            "User-Agent": "Mozilla/5.0 (compatible; JanosRFReleaseCheck/1.0)",
            "Origin": SITE,
            "Content-Type": "application/json",
        },
        method="POST",
    )
    try:
        with urllib.request.urlopen(request, timeout=20) as response:
            return response.status, json.load(response)
    except urllib.error.HTTPError as error:
        return error.code, json.load(error)


def verify_update_flow(record: dict) -> None:
    identity = {"mac": record["mac"], "signatureId": record["signatureId"]}
    status, challenge_response = api_json("/challenge", identity)
    challenge = challenge_response.get("challenge", "")
    if status != 200 or not re.fullmatch(r"[0-9]+\.[a-f0-9]{48}\.[a-f0-9]{64}", challenge):
        raise RuntimeError(f"Worker /challenge check failed: HTTP {status}")
    message = (f"janos-web-update-v1|{record['mac']}|{record['signatureId']}|{challenge}").encode()
    proof = hmac.new(bytes.fromhex(record["proofKey"]), message, hashlib.sha256).hexdigest()
    status, update = api_json("/update", {**identity, "challenge": challenge, "proof": proof})
    if status != 200 or update.get("release") != record["release"] or update.get("blob") != record["blob"]:
        raise RuntimeError(f"Worker /update returned a different release: HTTP {status}")


def verify_pages(version: str, images: dict[str, dict[str, bytes]]) -> None:
    for attempt in range(6):
        try:
            for profile, files in images.items():
                for name, expected in files.items():
                    status, actual, _ = http_bytes(f"{SITE}/releases/{version}/{profile}/{name}")
                    if status != 200 or actual != expected:
                        raise RuntimeError(f"Pages mismatch: {profile}/{name}, HTTP {status}")
            for name in SITE_FILES:
                status, actual, _ = http_bytes(f"{SITE}/{name}")
                if status != 200 or actual != (ROOT / name).read_bytes():
                    raise RuntimeError(f"Pages mismatch: {name}, HTTP {status}")
            status, _, headers = http_bytes(f"{API}/challenge", origin=SITE)
            if status != 204 or headers.get("Access-Control-Allow-Origin") != SITE:
                raise RuntimeError(f"Test Worker CORS check failed: HTTP {status}")
            return
        except (RuntimeError, urllib.error.URLError):
            if attempt == 5:
                raise
            time.sleep(3)


def publish(args: argparse.Namespace) -> None:
    os.umask(0o077)
    print("Validating firmware images")
    images = load_sources()
    version = version_for(images)
    print(f"Release: {version}")
    state = args.state_dir.expanduser().resolve()
    state.mkdir(parents=True, exist_ok=True, mode=0o700)
    keys = record_keys(state, args.record_keys_dir)
    verify_inventory(keys)
    keystore_hash = sha((LIC / "keystore_plaintext.bin").read_bytes())
    if args.dry_run:
        print("Dry run complete: source images and R2 key inventory are valid; no Cloudflare writes")
        return

    wrangler = wrangler_path()
    env = wrangler_env(state)
    try:
        identity = run([wrangler, "whoami"], env=env)
    except RuntimeError as error:
        raise RuntimeError("Cloudflare login is unavailable. Run 'cd worker && npx wrangler login' "
                           "on the janosrf account, then retry.\n" + str(error)) from error
    if ACCOUNT_ID not in identity:
        raise RuntimeError("Wrangler is not authenticated to the expected janosrf account")

    run_dir = state / "runs" / version
    before = run_dir / "previous-records"
    after = run_dir / "new-records"
    before.mkdir(parents=True, exist_ok=True)
    after.mkdir(parents=True, exist_ok=True)
    existing_versions = set()
    records = {}
    print(f"Downloading {len(keys)} current R2 records")
    for number, key in enumerate(keys, 1):
        current_path = run_dir / "current" / key
        current_path.parent.mkdir(parents=True, exist_ok=True)
        record = remote_record(wrangler, env, key, current_path)
        existing_versions.add(verify_record(key, record, state, keystore_hash))
        records[key] = record
        backup = before / key
        if not backup.exists():
            save_json(backup, record)
        if number % 25 == 0 or number == len(keys):
            print(f"  {number}/{len(keys)}")

    hashes = {profile: image_hashes(files) for profile, files in images.items()}
    for key, record in records.items():
        save_json(after / key, updated_record(record, version, hashes))
    staging = stage_public(state, run_dir, existing_versions, version, images)
    if args.dry_run_cloud:
        print(f"Cloud dry run complete; staged at {staging}. No Cloudflare writes")
        return

    try:
        verify_pages(version, images)
        print("Pages already matches this release; skipping duplicate deployment")
    except (RuntimeError, urllib.error.URLError):
        print("Deploying test Pages")
        output = run([wrangler, "pages", "deploy", str(staging), "--project-name", PROJECT,
                      "--commit-dirty=true"], env=env)
        print(output.strip()[-1000:])
        verify_pages(version, images)
    print("Pages: all 12 binaries and site files match, Worker CORS is ready")

    print(f"Uploading {len(keys)} test R2 records")
    for number, key in enumerate(keys, 1):
        if records[key] != json.loads((after / key).read_text()):
            run([wrangler, "r2", "object", "put", f"{BUCKET}/devices/{key}",
                 "--remote", "--file", str(after / key)], env=env)
        if number % 25 == 0 or number == len(keys):
            print(f"  {number}/{len(keys)}")
    for number, key in enumerate(keys, 1):
        downloaded = remote_record(wrangler, env, key, run_dir / "verified" / key)
        if downloaded != json.loads((after / key).read_text()):
            raise RuntimeError(f"Post-upload R2 mismatch: {key}")
        if number % 25 == 0 or number == len(keys):
            print(f"  verified {number}/{len(keys)}")
    verify_update_flow(json.loads((after / keys[0]).read_text()))
    print("Worker /challenge and /update returned the new release")
    print(f"SUCCESS: {SITE}/ serves version {version}; {len(keys)} R2 records verified")
    print(f"Previous R2 records: {before}")


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--dry-run", action="store_true", help="validate local images and key inventory only")
    parser.add_argument("--dry-run-cloud", action="store_true",
                        help="download and validate R2 records, stage files, but do not publish")
    parser.add_argument("--state-dir", type=Path, default=LIC / "web_test_state")
    parser.add_argument("--record-keys-dir", type=Path, default=Path("/tmp/janos-r2-all"),
                        help="first-run snapshot used only to discover existing R2 object keys")
    args = parser.parse_args()
    try:
        publish(args)
    except (OSError, ValueError, KeyError, TypeError, RuntimeError) as error:
        print(f"ERROR: {error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
