#!/usr/bin/env python3
"""The python pipeline worker: one stdin/stdout JSON request per line.

Protocol (one JSON object per line):
  request  {"cmd": "run", "code": "<python source>", ...inputs}
  response {"ok": true, ...result, "stdout": "..."}
           {"ok": false, "error": "...", "stdout": "..."}

Where the input table comes from (M1):
  csv:   the CSV text itself (the normal M1 path — the browser sends the wired
         input's table text);
  data:  a file path relative to the worker's cwd (the server pins cwd to the
         declared data directory). M0's path form, kept for the hello test.

What `code` runs against:
  __df    the input table as a pandas DataFrame (empty when no table came in);
  inputs  the request's `inputs` dict — the Code card's named string inputs;
  pd/io/json imported for you.

Result shape ("kind"):
  a single expression            → eval; a DataFrame becomes a `table` (columns
                                   + up to maxRows rows + the full rowCount),
                                   a Series becomes a one-column table, a dict
                                   becomes `outputs`, anything else a `value`;
  statements (anything that does
  not parse as one expression)   → exec; the request's `outNames` are collected
                                   from the namespace (a DataFrame value is
                                   written as CSV text) → `outputs`.

The worker never dies on user code: an exception is the error report, and the
next request still gets an answer.
"""
import io
import json
import sys
import traceback

import pandas as pd

PROGRAM = """
import pandas as pd
import io as io
import json as json
import traceback as traceback
__df = {df_source}
inputs = json.loads({inputs!r})
__names = json.loads({names!r})
__max_rows = {max_rows}
__captured = io.StringIO()
__out = {{"ok": True}}
__ns = {{"__name__": "__main__", "pd": pd, "io": io, "json": json, "__df": __df, "inputs": inputs, "__captured": __captured}}
try:
    with __captured_as(__captured):
        try:
            __tree = compile({code!r}, "<code>", "eval")
        except SyntaxError:
            exec(compile({code!r}, "<code>", "exec"), __ns)
            __result = {{name: __ns.get(name) for name in __names}}
            if all(__result[name] is None for name in __names):
                raise NameError("the code set no output: assign " + " / ".join(__names))
            __out["kind"] = "outputs"
            __out["outputs"] = {{name: __serialize(__result[name]) for name in __names}}
        else:
            __result = eval(__tree, __ns)
            if isinstance(__result, pd.DataFrame):
                __result = __result.reset_index(drop=True)
                __out["kind"] = "table"
                __out["columns"] = [str(c) for c in __result.columns]
                __out["rowCount"] = int(len(__result))
                __clean = __result.astype(object).where(pd.notna(__result), None)
                __out["rows"] = __clean.head(__max_rows).to_dict(orient="records")
            elif isinstance(__result, pd.Series):
                __frame = __result.to_frame(name=str(__result.name) if __result.name is not None else "value")
                __out["kind"] = "table"
                __out["columns"] = [str(c) for c in __frame.columns]
                __out["rowCount"] = int(len(__frame))
                __clean = __frame.astype(object).where(pd.notna(__frame), None)
                __out["rows"] = __clean.head(__max_rows).to_dict(orient="records")
            elif isinstance(__result, dict):
                __out["kind"] = "outputs"
                __out["outputs"] = {{str(k): __serialize(v) for k, v in __result.items()}}
            else:
                __out["kind"] = "value"
                __out["value"] = __to_jsonable(__result)
except BaseException as __error:
    __out = {{
        "ok": False,
        "error": "".join(traceback.format_exception_only(type(__error), __error)).strip(),
        "stdout": __captured.getvalue(),
    }}
__out["stdout"] = __captured.getvalue()
"""


def _serialize(value):
    """An output variable's text form: a DataFrame becomes CSV, anything else
    stays a string or becomes JSON (so a list of numbers survives the trip)."""
    if value is None or isinstance(value, str):
        return value
    if isinstance(value, pd.DataFrame):
        return value.to_csv(index=False)
    try:
        return json.dumps(value, default=str)
    except (TypeError, ValueError):
        return str(value)


def _to_jsonable(value):
    """A bare value: numbers/strings travel as-is; the rest becomes a string."""
    if value is None or isinstance(value, (bool, int, float, str)):
        return value
    try:
        return json.loads(json.dumps(value, default=str))
    except (TypeError, ValueError):
        return str(value)


def _captured_as(buffer):
    """contextlib.redirect_stdout, spelled out so PROGRAM needs no extra import."""
    import contextlib

    return contextlib.redirect_stdout(buffer)


def df_source(request: dict) -> str:
    if request.get("csv"):
        return 'pd.read_csv(io.StringIO({!r}))'.format(request["csv"])
    if request.get("data"):
        return "pd.read_csv({!r})".format(request["data"])
    return "pd.DataFrame()"


def handle(request: dict) -> dict:
    code = request.get("code", "")
    if not code.strip():
        return {"ok": False, "error": "no code"}
    try:
        program = PROGRAM.format(
            code=code,
            df_source=df_source(request),
            inputs=json.dumps(request.get("inputs") or {}, default=str),
            names=json.dumps(request.get("outNames") or ["output"]),
            max_rows=int(request.get("maxRows") or 10_000),
        )
        # The helpers the generated program calls (see PROGRAM). The user's own
        # namespace (`__ns`) never sees them.
        env = {
            "__name__": "__worker__",
            "__serialize": _serialize,
            "__to_jsonable": _to_jsonable,
            "__captured_as": _captured_as,
        }
        saved = sys.stdout
        try:
            sys.stdout = io.StringIO()  # print() in the plumbing must not pollute the protocol
            exec(compile(program, "<worker>", "exec"), env)  # noqa: S102 — by design: the pipeline runs user code
        finally:
            sys.stdout = saved
        return env["__out"]
    except Exception as error:  # the reply IS the error report — never crash the worker
        return {
            "ok": False,
            "error": "".join(traceback.format_exception_only(type(error), error)).strip(),
            "stdout": "",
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
        print(json.dumps(handle(request), default=str, allow_nan=False), flush=True)


if __name__ == "__main__":
    main()
