#!/usr/bin/env python3
"""The python pipeline worker: one stdin/stdout JSON request per line (M0 hello).

Protocol (one JSON object per line):
  request  {"cmd": "run", "code": "<python source>", "data": "<path inside data/>"}
  response {"ok": true, "columns": [...], "rows": [...], "stdout": "..."}
           {"ok": false, "error": "...", "stdout": "..."}

`code` runs with `data` available as `__df`, a pandas DataFrame read from the
given csv. A DataFrame result reports its columns plus the first rows; anything
else reports a single `value` column (a list spreads across it). M1 pins the
working directory to the declared data directory; M0 runs from the repo root.
"""
import io
import json
import sys
import traceback

PROGRAM = """
import pandas as pd
import sys as __sys
__df = pd.read_csv({data!r})
__result = ({code})
__out = {{"ok": True}}
if hasattr(__result, "columns") and hasattr(__result, "head"):
    __out["columns"] = [str(c) for c in __result.columns]
    __out["rows"] = __result.head(5).to_dict(orient="records")
elif hasattr(__result, "tolist"):
    __out["columns"] = ["value"]
    __out["rows"] = [{{"value": v}} for v in __result.tolist()]
else:
    __out["columns"] = ["value"]
    __out["rows"] = [{{"value": __result}}]
__out["stdout"] = __captured.getvalue()
"""


def handle(request: dict) -> dict:
    code = request.get("code", "")
    data = request.get("data", "")
    try:
        program = PROGRAM.format(data=data, code=code)
        captured = io.StringIO()
        env: dict = {"__captured": captured}
        saved = sys.stdout
        try:
            sys.stdout = captured
            exec(compile(program, "<code>", "exec"), {"__name__": "__main__"}, env)  # noqa: S102 — by design: the pipeline runs user code
        finally:
            sys.stdout = saved
        out = env["__out"]
        out.setdefault("stdout", captured.getvalue())
        return out
    except Exception as error:  # the reply IS the error report — never crash the worker
        return {
            "ok": False,
            "error": "".join(traceback.format_exception_only(type(error), error)).strip(),
            "stdout": captured.getvalue() if "captured" in locals() else "",
        }


def main() -> None:
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            request = json.loads(line)
        except json.JSONDecodeError as error:
            print(json.dumps({"ok": False, "error": f"bad request line: {error}"}), flush=True)
            continue
        if request.get("cmd") == "stop":
            break
        if request.get("cmd") != "run":
            print(json.dumps({"ok": False, "error": f"unknown cmd: {request.get('cmd')!r}"}), flush=True)
            continue
        print(json.dumps(handle(request)), flush=True)


if __name__ == "__main__":
    main()
