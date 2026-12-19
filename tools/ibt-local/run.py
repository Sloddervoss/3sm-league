"""One opt-in, post-session laboratory replay; never invoked by the connector."""
import json
import math
from pathlib import Path
import sys


FLAGS = {'--consent-local', '--closed', '--replay'}
MAX_BYTES = 32 * 1024 * 1024


def read_anchors(stream):
    line = stream.readline(2049)
    if len(line) > 2048 or not line.endswith(b'\n'):
        raise ValueError
    anchors = json.loads(line.decode('ascii'))
    if not isinstance(anchors, list) or len(anchors) != 3:
        raise ValueError
    for row in anchors:
        if not isinstance(row, list) or len(row) != 7:
            raise ValueError
        for i, v in enumerate(row):
            if i in (3, 5):
                if type(v) not in (int, float) or not math.isfinite(v):
                    raise ValueError
            elif type(v) is not int:
                raise ValueError
    return anchors


def replay(args):
    if len(args) != len(FLAGS) or set(args) != FLAGS:
        raise ValueError
    stream = getattr(sys.stdin, 'buffer', None)
    if stream is None or stream.isatty():
        raise ValueError
    anchors = read_anchors(stream)
    data = stream.read(MAX_BYTES + 1)
    if not 0 < len(data) <= MAX_BYTES:
        raise ValueError
    # Isolated mode excludes the script directory; allow trusted sibling modules only.
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    from ibt_reader import read_disk
    from ibt_join import summarize
    return json.dumps(summarize(read_disk(data), anchors), allow_nan=False)


if __name__ == '__main__':
    try:
        print(replay(sys.argv[1:]))
    except (ValueError, RecursionError, OverflowError, OSError, KeyboardInterrupt):
        sys.stderr.buffer.write(b'replay refused\n')
        sys.exit(2)
