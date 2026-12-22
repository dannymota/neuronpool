import json
import sys
import traceback


def say(message):
    sys.stdout.write(json.dumps(message) + "\n")
    sys.stdout.flush()


def serve(answer, failure):
    for stream in (sys.stdout, sys.stderr):
        stream.reconfigure(encoding="utf-8", errors="backslashreplace")
    for raw in sys.stdin.buffer:
        try:
            ask = json.loads(raw.decode("utf-8"))
            say({"ok": True, **answer(ask)})
        except Exception as error:
            traceback.print_exc(file=sys.stderr)
            say({"ok": False, "error": failure(error), "detail": str(error)[:400]})
