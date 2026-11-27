"""Load pinned historical reset fixture bytes without an operator script."""
import hashlib
import tarfile
from pathlib import Path

ARCHIVE_SHA256 = "f79cfd440df77d7fda482e707126df7fe84167551644d5540eb8874c44d52c57"
ARCHIVE_SIZE = 223402
RELEASE_ID = "host-fa9eb6b5d217af95b920"
ORIGINAL_SHA256 = "1b53161569e3d26424f6f6b36e565209cc639dc934056f47cb902ef998f52a00"
REPLACEMENT_SHA256 = "467d6f496c9d0ab06ba10799269e13f4cf8738ea6bdb01f4293412ffa50a07b2"


def historical_launchers(repository: Path) -> tuple[bytes, bytes]:
    """Reconstruct only the pinned content that the legacy reset gate verifies."""
    path = repository / "scripts/fixtures/outpost2-original-release.tar.gz"
    data = path.read_bytes()
    if len(data) != ARCHIVE_SIZE or hashlib.sha256(data).hexdigest() != ARCHIVE_SHA256:
        raise ValueError("Historical archive fixture changed")
    with tarfile.open(path) as archive:
        payload = archive.extractfile("./server/browser-engine/launch.py")
        if payload is None:
            raise ValueError("Historical launcher fixture is missing")
        original = payload.read()
    start = original.index(b'    """Resolve only')
    end = original.index(b"    # Never pass")
    replacement = (original[:start].replace(b"import json\n", b"import json\nimport os\n")
                   + REPLACEMENT_BODY + original[end:])
    if (hashlib.sha256(original).hexdigest(), hashlib.sha256(replacement).hexdigest()) != (ORIGINAL_SHA256, REPLACEMENT_SHA256):
        raise ValueError("Historical launcher fixture changed")
    return original, replacement


REPLACEMENT_BODY = b'''    """Resolve launch settings for the pinned installed browser.

    Camoufox's launch_options may provision its pinned fpgen model and start a
    host GPU probe before returning these settings.
    """
    # Firefox's profile service needs HOME even with an explicit GPU probe profile.
    probe_env = {
        key: os.environ[key]
        for key in ("PATH", "HOME", "LANG", "TMPDIR", "XDG_CACHE_HOME", "XDG_CONFIG_HOME")
        if os.environ.get(key)
    }
    if not probe_env.get("HOME"):
        raise RuntimeError(
            "Camoufox requires a non-empty HOME; set it to the coordinator user's "
            "home directory before starting browser work"
        )
    with contextlib.redirect_stdout(sys.stderr):
        executable = selected_launch_path(BROWSER_VERSION)
        if not Path(executable).is_file():
            raise RuntimeError("The pinned Camoufox browser is not installed")
        options = launch_options(
            executable_path=executable,
            headless=True,
            os={"darwin": "macos", "linux": "linux", "win32": "windows"}[sys.platform],
            enable_cache=True,
            exclude_addons=list(DefaultAddons),
            humanize=False,
            env=probe_env,
        )
'''
