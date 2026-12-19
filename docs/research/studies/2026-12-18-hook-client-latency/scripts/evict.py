#!/usr/bin/env python3
"""Drop the page cache of the given files (unprivileged: posix_fadvise DONTNEED). Used for the cold runs."""
import os, sys
for path in sys.argv[1:]:
    try:
        fd = os.open(path, os.O_RDONLY)
        os.posix_fadvise(fd, 0, 0, os.POSIX_FADV_DONTNEED)
        os.close(fd)
    except OSError as e:
        print(f"evict: {path}: {e}", file=sys.stderr)
