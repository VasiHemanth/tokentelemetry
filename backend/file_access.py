"""Which local files the API may hand out, and which ids may become part of a path.

These rules hold for every caller. Who is asking (this PC, a localhost page, a device
with the access token) is checked elsewhere, and never widens what is allowed here.
"""
import os
import re
from pathlib import Path
from typing import Any, Iterable, Optional, Tuple

from recall_sources import is_never_index

#: a folder, and the only paths below it that may be served
Rule = Tuple[Path, "re.Pattern[str]"]

# What would let an id leave its folder or name an alternate stream: a separator, a
# colon (drive or NTFS ADS), a glob metacharacter, a control char, a quote/pipe/angle.
_NOT_AN_ID = re.compile(r"""[\\/:*?\[\]"<>|\x00-\x1f\x7f]""")


def is_plain_id(value: Any) -> bool:
    """A value safe to put into a file name or glob. Rejects separators, drives,
    NTFS streams, glob metacharacters and control chars. Also rejects leading or
    trailing whitespace and a trailing dot, and a name made only of dots/spaces,
    because Windows silently strips trailing spaces/dots, so ".. " collapses to
    ".." and would traverse (GHSA-qxf3-5wv9-fwqx / GHSA-3w4h)."""
    if not isinstance(value, str) or not value:
        return False
    # Bound by UTF-8 bytes with headroom for a suffix (e.g. ".jsonl"), so a 255
    # code-point id can't overflow a 255-byte filename and raise ENAMETOOLONG (500).
    if len(value.encode("utf-8", "ignore")) > 200:
        return False
    if value != value.strip(" ") or value.endswith("."):
        return False
    if set(value) <= {".", " "}:  # '.', '..', '. ', '..  ' → a traversal after Win strips it
        return False
    return not _NOT_AN_ID.search(value)


def rule(folder: Path, shape: str) -> Rule:
    return folder, re.compile(shape, re.I)


def servable_file(raw: Any, rules: Iterable[Rule]) -> Optional[Path]:
    """The real path behind ``raw`` if a rule allows it, else None. A link is judged by
    where it ends, so one inside an allowed folder cannot reach a file outside it."""
    # Judged as text first: only looking at a network path already contacts that computer.
    if not isinstance(raw, str) or "\x00" in raw or raw[:2].replace("/", "\\") == "\\\\":
        return None
    try:
        path = os.path.abspath(raw)
        if os.name == "nt" and ":" in os.path.splitdrive(path)[1]:
            return None  # an alternate stream, which would hide the real file type
        for folder, shape in rules:
            real_folder = Path(os.path.realpath(folder))
            if not any(Path(path).is_relative_to(f) for f in (os.path.abspath(folder), real_folder)):
                continue
            real = Path(os.path.realpath(path))
            if not real.is_relative_to(real_folder):
                continue
            inside = real.relative_to(real_folder)
            # is_never_index is checked on BOTH the folder-relative path and the full
            # resolved path, so a root symlinked/env-pointed into a never-index dir
            # (e.g. antigravity-backup, credentials, .ssh) is still refused.
            if (shape.fullmatch(inside.as_posix())
                    and not is_never_index(inside) and not is_never_index(real)
                    and real.is_file()):
                return real
    except (OSError, ValueError):
        pass
    return None


def is_instruction_file(path: Path) -> bool:
    """False when something named like CLAUDE.md is a link to another kind of file.

    is_never_index is given the RESOLVED path, not just its basename, so a symlink
    CLAUDE.md -> ~/.ssh/notes.md (where the target dir, not the name, is sensitive)
    is refused."""
    real = Path(os.path.realpath(path))
    return (real.suffix.lower() in (".md", ".mdc") or real.name == ".cursorrules") and not is_never_index(real)
