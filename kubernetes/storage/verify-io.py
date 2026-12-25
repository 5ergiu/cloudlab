import errno
import hashlib
import json
import os
import random
import shutil
import sys
import tempfile
import time


def mount(root):
    with open("/proc/self/mountinfo", encoding="ascii") as source:
        for line in source:
            left, right = line.rstrip().split(" - ", 1)
            fields = left.split()
            details = right.split()
            if fields[4] == root:
                options = fields[5].split(",") + details[2].split(",")
                if details[0] != "cifs" or "seal" not in options or "rw" not in options:
                    raise RuntimeError("Expected an encrypted read-write CIFS mount, not a local fallback")
                dialect = next(option.split("=", 1)[1] for option in options if option.startswith("vers="))
                if dialect != "3.1.1":
                    raise RuntimeError("The qualified SMB 3.1.1 dialect is required")
                return dialect
    raise RuntimeError("The expected CIFS mount is absent")


if len(sys.argv) not in (4, 5) or (len(sys.argv) == 5 and sys.argv[4] != "--large"):
    raise RuntimeError("Use writer reader identity [--large]")
writer, reader, identity = sys.argv[1:4]
large = len(sys.argv) == 5
payload_bytes = 4 * 1024**3 if large else 32 * 1024**2
writer_dialect = mount(writer)
reader_dialect = mount(reader)
if os.geteuid() != 1000:
    raise RuntimeError("Expected the application UID")
space = os.statvfs(writer)
capacity = space.f_blocks * space.f_frsize
available = space.f_bavail * space.f_frsize
if capacity < 1024**4 * 0.9 or available < capacity * 0.2:
    raise RuntimeError("The real share capacity/reserve is unqualified")
library = os.path.join(writer, "media")
if large and not os.path.isdir(library):
    raise RuntimeError("Large-file acceptance cannot initialize a missing library")
os.makedirs(library, exist_ok=True)
sentinel = os.path.join(library, ".cloudlab-share-identity")
if os.path.exists(sentinel):
    with open(sentinel, encoding="ascii") as source:
        if source.read() != identity:
            raise RuntimeError("Wrong writable share identity")
else:
    if large:
        raise RuntimeError("Large-file acceptance requires the existing share identity")
    with open(sentinel, "x", encoding="ascii") as target:
        target.write(identity)
        target.flush()
        os.fsync(target.fileno())
with open(os.path.join(reader, ".cloudlab-share-identity"), encoding="ascii") as source:
    if source.read() != identity:
        raise RuntimeError("Read-only and writable shares do not map to the same library")
directory = tempfile.mkdtemp(prefix=".cloudlab-io-", dir=library)
try:
    path = os.path.join(directory, "payload")
    expected = hashlib.sha256()
    chunk = random.Random(0).randbytes(1024 * 1024)
    start = time.monotonic()
    with open(path, "xb") as target:
        for _ in range(payload_bytes // len(chunk)):
            target.write(chunk)
            expected.update(chunk)
        target.flush()
        os.fsync(target.fileno())
    write_seconds = time.monotonic() - start
    if os.stat(path).st_size != payload_bytes:
        raise RuntimeError("The real file size differs from the required payload")
    renamed = os.path.join(directory, "renamed")
    os.rename(path, renamed)
    relative = os.path.basename(directory)
    actual = hashlib.sha256()
    with open(os.path.join(reader, relative, "renamed"), "rb") as source:
        while data := source.read(1024 * 1024):
            actual.update(data)
    if expected.digest() != actual.digest():
        raise RuntimeError("Reader integrity differs after writer rename/flush")
    reader_target = os.path.join(reader, relative, "reader-write")
    try:
        with open(reader_target, "xb") as target:
            target.write(b"must-not-succeed")
    except OSError as error:
        if error.errno not in (errno.EACCES, errno.EPERM, errno.EROFS):
            raise
        denied_errno = error.errno
    else:
        os.unlink(reader_target)
        raise RuntimeError("Server read-only enforcement failed")
    try:
        linked = os.path.join(directory, "hardlink")
        os.link(renamed, linked)
        if os.stat(renamed).st_nlink < 2 or os.stat(linked).st_nlink < 2:
            raise RuntimeError("The server did not report a real hardlink")
        with open(os.path.join(reader, relative, "hardlink"), "rb") as source:
            linked_hash = hashlib.sha256()
            while data := source.read(1024 * 1024):
                linked_hash.update(data)
        if linked_hash.digest() != expected.digest():
            raise RuntimeError("Hardlink content differs through the reader account")
        hardlinks = True
    except OSError as error:
        if error.errno not in (errno.EOPNOTSUPP, errno.ENOTSUP):
            raise
        hardlinks = False
    result = {
        "encryptedCifsVerified": True,
        "writerDialect": writer_dialect,
        "readerDialect": reader_dialect,
        "nonrootUid": os.geteuid(),
        "capacityBytes": capacity,
        "availableBytes": available,
        "payloadBytes": payload_bytes,
        "durableWriteSeconds": round(write_seconds, 4),
        "sharedLibraryIdentityVerified": True,
        "readerIntegrityVerified": True,
        "serverReadOnlyEnforced": True,
        "readOnlyDeniedErrno": denied_errno,
        "hardlinksSupported": hardlinks,
        "largeFourGiBFilesQualified": large,
        "storageFailureGuardsQualified": False,
        "mediaCutover": False,
    }
finally:
    shutil.rmtree(directory)
print(json.dumps(result))
