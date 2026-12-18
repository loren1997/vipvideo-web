"""Add the Haqu K2 Pro profile to this project's unsigned release before signing."""

import argparse
import io
from pathlib import Path
import re
import zipfile
import zlib


PROFILE = "assets/vipvideo-projector.txt"
VALUE = b"haqu-k2-pro\n"
REQUIRED = ("AndroidManifest.xml", "classes.dex", "resources.arsc",
            "assets/app-legacy.js", "assets/tv.css")
V1_SIGNATURE = re.compile(r"META-INF/(?:SIG-.*|.*\.(?:SF|RSA|DSA|EC))", re.I)


def check_source(apk, data):
    names = apk.namelist()
    # The v2/v3 signing block footer ends immediately before the ZIP directory.
    if (data[:apk.start_dir].endswith(b"APK Sig Block 42")
            or any(V1_SIGNATURE.fullmatch(name) for name in names)):
        raise ValueError("Expected an unsigned APK")
    if len(set(names)) != len(names) or PROFILE in names:
        raise ValueError("Duplicate entry or existing projector profile")
    for name in REQUIRED:
        if name not in names or not apk.getinfo(name).file_size:
            raise ValueError(f"Missing or empty APK entry: {name}")
    if apk.testzip() is not None:
        raise ValueError("Invalid source APK CRC")


def add_profile(source, destination):
    data = Path(source).read_bytes()
    with zipfile.ZipFile(io.BytesIO(data)) as original:
        check_source(original, data)
        # Append at the old central directory, keeping the aligned local headers
        # and compressed contents intact. A fixed date makes builds reproducible.
        buffer = io.BytesIO(data)
        with zipfile.ZipFile(buffer, "a") as output:
            output.writestr(zipfile.ZipInfo(PROFILE), VALUE, zipfile.ZIP_DEFLATED)
        result = buffer.getvalue()
        with zipfile.ZipFile(buffer) as updated:
            if updated.namelist() != original.namelist() + [PROFILE] or updated.testzip():
                raise ValueError("Unexpected output APK entries or CRC")
            if result[:original.start_dir] != data[:original.start_dir]:
                raise ValueError("Original APK bytes changed")
            for old in original.infolist():
                new = updated.getinfo(old.filename)
                if (old.header_offset != new.header_offset
                        or original.read(old) != updated.read(new)):
                    raise ValueError(f"Changed APK entry: {old.filename}")
            if (updated.getinfo(PROFILE).compress_type != zipfile.ZIP_DEFLATED
                    or updated.read(PROFILE) != VALUE):
                raise ValueError("Invalid projector profile")

    # Exclusive creation also rejects aliases of the input path.
    with Path(destination).open("xb") as target:
        target.write(result)


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("source", metavar="INPUT-unsigned.apk")
    cli.add_argument("destination", metavar="OUTPUT-unsigned.apk")
    args = cli.parse_args()
    try:
        add_profile(args.source, args.destination)
    except (OSError, ValueError, RuntimeError, zipfile.BadZipFile, zlib.error) as error:
        cli.error(str(error))
