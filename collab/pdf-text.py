"""Extract a bounded preview in an isolated process. Stdout is private JSON IPC."""
import json
import logging
import sys
import warnings
from itertools import islice

logging.disable(logging.CRITICAL)
warnings.simplefilter("ignore")


def read_pdf(filename):
    try:
        from pypdf import PdfReader
        from pypdf.constants import UserAccessPermissions
    except ImportError:
        return {"status": "unavailable"}
    with open(filename, "rb") as stream:
        reader = PdfReader(stream, strict=False)
        if reader.is_encrypted:
            if not reader.decrypt(""):
                return {"status": "password"}
            perms = reader.user_access_permissions
            if perms is not None and not (perms & UserAccessPermissions.EXTRACT):
                return {"status": "restricted"}
        chunks = []
        remaining = 128_000
        images = False
        for page in islice(reader.pages, 20):
            value = (page.extract_text() or "").strip()
            if value:
                chunks.append(value[:remaining])
                remaining -= len(chunks[-1])
                if remaining <= 0:
                    break
            elif not images:
                # Keys identify image objects without rasterizing full pages.
                images = bool(page.images.keys())
        if chunks:
            return {"status": "text", "text": "\n\n".join(chunks)}
        return {"status": "image" if images else "empty"}


if __name__ == "__main__":
    try:
        result = read_pdf(sys.argv[1])
    except Exception:
        result = {"status": "invalid"}
    sys.stdout.buffer.write(json.dumps(result, ensure_ascii=False).encode("utf-8", "replace"))
