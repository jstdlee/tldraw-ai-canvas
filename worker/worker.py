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
import resource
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
__fullrun = {fullrun}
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
                # M5 full run: the downstream nodes need the FULL table text — it
                # travels in-process (server ↔ worker stdin), never to the browser.
                if __fullrun:
                    __out["csv"] = __result.to_csv(index=False)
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
            fullrun="True" if request.get("fullrun") else "False",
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
        out = env["__out"]
        # M5 full run: the worker process's own peak memory (KB), for the run notes.
        if out.get("ok") and request.get("fullrun"):
            out["maxrssKb"] = int(resource.getrusage(resource.RUSAGE_SELF).ru_maxrss)
        return out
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
        if request.get("cmd") == "atom":
            _print_reply(handle_atom(request))
            continue
        if request.get("cmd") != "run":
            print(json.dumps({"ok": False, "error": f"unknown cmd: {request.get('cmd')!r}"}), flush=True)
            continue
        _print_reply(handle(request))


def _print_reply(reply: dict) -> None:
    """One reply per request, as one stdout line — never a crash: a reply that
    cannot serialize strictly (a NaN/Infinity a run produced) comes back as a
    structured error instead of killing the worker (the next request must get
    an answer)."""
    try:
        print(json.dumps(reply, default=str, allow_nan=False), flush=True)
    except (ValueError, TypeError):
        print(json.dumps({"ok": False, "error": "the run produced a value JSON cannot represent (NaN/Infinity)"}, flush=True))


# ---------------------------------------------------------------------------
# M5 full run: the builtin atoms' server-side pandas equivalents.
#
# One `{"cmd":"atom", "kind":..., "csv":<full table text> | "data":<relpath>,
# "params":{...}}` request per node. The reply carries the FULL output text
# (`csv` — it stays in-process, never reaching the browser) plus the summary
# fields (columns / rowCount / a ≤maxRows sample / the chart's aggregated data).
# The ops mirror shared/tableOps.ts's runTable semantics (the unit tests compare
# the two); an op the catalog doesn't promise answers "unsupported in full run".
# ---------------------------------------------------------------------------

ATOM_OPS = {"select", "drop", "rename", "filter", "regexp", "sort", "dedupe", "head", "skip_first", "groupby", "pivot", "unpivot"}
CHART_KINDS = ("chart_line", "chart_bar", "chart_pie")
CHART_POINT_CAP = 1000
PIE_MAX_SLICES = 12


def _split_list(value):
    return [p.strip() for p in (value or "").split(",") if p.strip()]


def _num(value):
    """shared/tableText.ts's toNumber: '' parses as 0 there, and the op mirrors keep that."""
    return float(str(value).strip().replace(",", ""))


def _finite(value):
    try:
        n = float(str(value).strip().replace(",", ""))
    except (TypeError, ValueError):
        return None
    return n


def _column(df, name, who):
    if name not in df.columns:
        raise ValueError(f"{who}: no column named {name}")
    return df[name]


def _op_select(df, p):
    names = _split_list(p.get("columns"))
    if not names:
        raise ValueError("Keep columns: choose at least one column")
    for name in names:
        if name not in df.columns:
            raise ValueError(f"Keep columns: no column named {name}")
    return df[names]


def _op_drop(df, p):
    names = _split_list(p.get("columns"))
    if not names:
        raise ValueError("Remove columns: choose at least one column")
    return df.drop(columns=[n for n in names if n in df.columns])


def _op_rename(df, p):
    column = (p.get("column") or "").strip()
    name = (p.get("name") or "").strip()
    if not column:
        raise ValueError("Rename column: choose a column")
    if not name:
        raise ValueError("Rename column: name the new column")
    _column(df, column, "Rename column")
    return df.rename(columns={column: name})


def _op_filter(df, p):
    column = p.get("column") or ""
    if not column:
        raise ValueError("Filter rows: choose a column")
    series = _column(df, column, "Filter rows")
    cond = p.get("as") or "="
    target = p.get("with") or ""
    values = series.astype(object).where(pd.notna(series), "").map(lambda v: str(v))
    if cond == "empty":
        mask = values.map(lambda v: v.strip() == "")
    elif cond == "notempty":
        mask = values.map(lambda v: v.strip() != "")
    elif cond == "contains":
        mask = values.map(lambda v: target in v)
    elif cond == "starts":
        mask = values.map(lambda v: v.startswith(target))
    elif cond == "ends":
        mask = values.map(lambda v: v.endswith(target))
    elif cond == "regex":
        import re

        mask = values.map(lambda v: re.search(target, v) is not None)
    else:
        a_num = _finite(target)
        other_num = values.map(lambda v: _finite(v) if str(v).strip() != "" else None)

        def compare(v, o):
            if a_num is not None and o is not None:
                a, b = o, a_num
            else:
                a, b = v, target
            if cond == "=":
                return a == b
            if cond == "!=":
                return a != b
            if cond == ">":
                return a > b
            if cond == ">=":
                return a >= b
            if cond == "<":
                return a < b
            if cond == "<=":
                return a <= b
            raise ValueError(f"Filter rows: unknown condition {cond}")

        mask = values.map(lambda v: compare(v, _finite(v) if str(v).strip() != "" else None) if (a_num is not None and _finite(v) is not None) else compare(v, None))
    return df[mask]


def _op_regexp(df, p):
    import re

    column = p.get("column") or ""
    if not column:
        raise ValueError("Keep rows matching pattern: choose a column")
    series = _column(df, column, "Keep rows matching pattern")
    pattern = p.get("pattern") or ""
    return df[series.astype(object).where(pd.notna(series), "").map(lambda v: re.search(pattern, str(v)) is not None)]


def _sort_compare(a, b, indexes, desc):
    """shared/tableOps.ts's sort comparator, mirrored: numbers numerically, everything
    else locale-ish strings (empty first), first difference wins, one global reverse."""
    for index in indexes:
        av = a[index]
        bv = b[index]
        an = _finite(av) if str(av).strip() != "" else None
        bn = _finite(bv) if str(bv).strip() != "" else None
        if an is not None and bn is not None:
            cmp = (an > bn) - (an < bn)
        else:
            sa = "" if av is None else str(av)
            sb = "" if bv is None else str(bv)
            cmp = (sa > sb) - (sa < sb)
        if cmp != 0:
            return -cmp if desc else cmp
    return 0


def _op_sort(df, p):
    names = _split_list(p.get("columns") or p.get("column"))
    if not names:
        raise ValueError("Sort: choose a column")
    for name in names:
        _column(df, name, "Sort")
    indexes = [list(df.columns).index(n) for n in names]
    desc = "desc" in (p.get("as") or "").lower()
    import functools

    rows = [tuple(r) for r in df.astype(object).where(pd.notna(df), "").itertuples(index=False, name=None)]
    rows.sort(key=functools.cmp_to_key(lambda a, b: _sort_compare(a, b, indexes, desc)))
    return pd.DataFrame(rows, columns=list(df.columns))


def _op_dedupe(df, p):
    names = _split_list(p.get("columns"))
    subset = names if names and all(n in df.columns for n in names) else None
    if names and subset is None:
        raise ValueError("Remove duplicate rows: no column named " + next(n for n in names if n not in df.columns))
    return df.drop_duplicates(subset=subset, keep="first")


def _op_head(df, p):
    try:
        n = int(float(p.get("with")))
    except (TypeError, ValueError):
        raise ValueError("First N rows: give a non-zero count")
    if n == 0:
        raise ValueError("First N rows: give a non-zero count")
    return df.head(n) if n > 0 else df.tail(-n)


def _op_skip_first(df, p):
    raw = (p.get("with") or "").strip()
    n = 1 if raw == "" else int(float(raw))
    if n < 0:
        raise ValueError("Skip first N rows: give a whole number of 0 or more")
    return df.iloc[n:]


_GROUP_FNS = {"sum", "avg", "count", "count_distinct", "median", "min", "max", "first", "last", "list"}


def _fmt(n):
    """runTable String()s a JS number: integral values print without a decimal tail."""
    return str(int(n)) if n == int(n) else str(n)


def _aggregate_cell(values, fn):
    """One summary cell over raw string values (runTable's semantics)."""
    if fn == "count":
        return str(len(values))
    if fn == "count_distinct":
        return str(len(set(values)))
    nums = [_finite(v) for v in values]
    nums = [n for n in nums if n is not None]
    if fn == "list":
        return " | ".join(v for v in values if v)
    if fn == "first":
        return values[0] if values else ""
    if fn == "last":
        return values[-1] if values else ""
    if fn in ("avg", "median", "min", "max") and not nums:
        return ""
    if fn == "sum" and not nums:
        return "0"
    if fn == "avg":
        return _fmt(sum(nums) / len(nums))
    if fn == "median":
        s = sorted(nums)
        mid = len(s) // 2
        return _fmt(s[mid] if len(s) % 2 else (s[mid - 1] + s[mid]) / 2)
    if fn == "min":
        return _fmt(min(nums))
    if fn == "max":
        return _fmt(max(nums))
    return _fmt(sum(nums))


def _op_groupby(df, p):
    group_cols = _split_list(p.get("column"))
    if not group_cols:
        raise ValueError("Group and summarise: choose at least one group column")
    for name in group_cols:
        _column(df, name, "Group and summarise")
    aggs = []
    for spec in _split_list(p.get("columns") or "*:count"):
        parts = spec.split(":")
        column = parts[0].strip()
        fn = parts[1].strip().lower() if len(parts) > 1 else ""
        alias = parts[2].strip() if len(parts) > 2 else ""
        if not column or not fn:
            raise ValueError("Group and summarise: a summary looks like score:sum (or score:sum:alias)")
        if fn not in _GROUP_FNS:
            raise ValueError(f"Group and summarise: unknown summary function \"{fn}\"")
        if column != "*" and column not in df.columns:
            raise ValueError(f"Group and summarise: no column named {column}")
        aggs.append({"column": column, "fn": fn, "as": alias})
    # Encounter order for the groups (pandas' sort=False), like runTable's map.
    grouped = df.groupby(group_cols, sort=False, dropna=False)
    headers = list(group_cols) + [
        a["as"] or (a["fn"] if a["column"] == "*" else f"{a['fn']}_{a['column']}") for a in aggs
    ]
    rows = []
    for key, members in grouped:
        keys = key if isinstance(key, tuple) else (key,)
        keys = ["" if k is None or (isinstance(k, float) and pd.isna(k)) else (str(k) if not isinstance(k, str) else k) for k in keys]
        cells = []
        for a in aggs:
            if a["column"] == "*":
                # "*" has no real column: count counts members, the rest is meaningless.
                cells.append(str(len(members)) if a["fn"] == "count" else _aggregate_cell([], a["fn"]))
            else:
                raw = members[a["column"]].astype(object).where(pd.notna(members[a["column"]]), "").map(lambda v: str(v))
                values = raw.tolist()
                if a["fn"] == "count":
                    cells.append(str(len(members)))
                else:
                    cells.append(_aggregate_cell(values, a["fn"]))
        rows.append(keys + cells)
    return pd.DataFrame(rows, columns=headers)


def _op_pivot(df, p):
    row_cols = _split_list(p.get("column"))
    header_col = _split_list(p.get("columns"))
    if not row_cols or not header_col:
        raise ValueError("Pivot: choose the row and header columns")
    header_col = header_col[0]
    value_col = p.get("extra") or p.get("name")
    if not value_col:
        raise ValueError("Pivot: choose the value column")
    fn = (p.get("as") or "sum").strip()
    fill = p.get("with") or ""
    totals = bool(p.get("totals"))
    for name in row_cols + [header_col, value_col]:
        _column(df, name, "Pivot")
    columns = []
    seen = set()
    for v in df[header_col].astype(object).where(pd.notna(df[header_col]), "").map(lambda v: str(v)):
        if v not in seen:
            seen.add(v)
            columns.append(v)
    row_keys = {}
    cells = {}
    for row in df.astype(object).where(pd.notna(df), "").itertuples(index=False, name=None):
        cols = list(df.columns)
        key_parts = tuple("" if row[cols.index(c)] is None else str(row[cols.index(c)]) for c in row_cols)
        c = "" if row[cols.index(header_col)] is None else str(row[cols.index(header_col)])
        n = _finite(row[cols.index(value_col)])
        key = "\x01".join(key_parts)
        row_keys.setdefault(key, key_parts)
        cell = cells.setdefault(key, {})
        cell.setdefault(c, [])
        if n is not None:
            cell[c].append(n)
    def cell_text(nums):
        # pivotAggregate counts numeric cells only (nums are already finite-only).
        text = str(len(nums or [])) if fn == "count" else _aggregate_cell([str(n) for n in (nums or [])], fn)
        return fill if text == "" else text
    headers = list(row_cols) + list(columns) + (["Total"] if totals else [])
    rows = []
    for key, parts in row_keys.items():
        cell = cells.get(key, {})
        values = [cell_text(cell.get(c)) for c in columns]
        if totals:
            values.append(cell_text([n for c in columns for n in cell.get(c, [])]))
        rows.append(list(parts) + values)
    if totals:
        totals_row = [cell_text([n for key in row_keys for n in cells[key].get(c, [])]) for c in columns]
        grand = [n for key in row_keys for c in columns for n in cells[key].get(c, [])]
        totals_row.append(cell_text(grand))
        rows.append(["Total"] * len(row_cols) + totals_row)
    return pd.DataFrame(rows, columns=headers)


def _op_unpivot(df, p):
    id_cols = _split_list(p.get("columns"))
    value_cols = _split_list(p.get("columns2"))
    if not id_cols:
        raise ValueError("Columns to rows: choose at least one id column")
    if not value_cols:
        raise ValueError("Columns to rows: choose at least one value column")
    for name in id_cols + value_cols:
        _column(df, name, "Columns to rows")
    key_name = (p.get("name") or "key").strip() or "key"
    value_name = (p.get("as") or "value").strip() or "value"
    # Per-row interleave (runTable's unpivotTable): each source row expands into
    # its key/value pairs consecutively — a plain concat would put every qty row
    # before every price row.
    parts = []
    for value_col in value_cols:
        part = df[id_cols + [value_col]].copy()
        part.columns = id_cols + [value_name]
        part.insert(len(id_cols), key_name, value_col)
        part["__row"] = range(len(part))
        parts.append(part)
    merged = pd.concat(parts, ignore_index=True)
    merged = merged.sort_values("__row", kind="stable").drop(columns="__row").reset_index(drop=True)
    return merged


def _df_source(request):
    """The atom's input table: the full CSV text (in-process), or a declared data file."""
    if request.get("csv"):
        return pd.read_csv(io.StringIO(request["csv"]))
    if request.get("data"):
        return pd.read_csv(request["data"])
    return pd.DataFrame()


def _table_reply(df, max_rows, fullrun):
    df = df.reset_index(drop=True)
    clean = df.astype(object).where(pd.notna(df), None)
    out = {
        "ok": True,
        "kind": "table",
        "columns": [str(c) for c in df.columns],
        "rowCount": int(len(df)),
        "rows": clean.head(max_rows).to_dict(orient="records"),
    }
    if fullrun:
        out["csv"] = _csv_text(df)
    return out


def _csv_text(df):
    """The FULL result text. runTable String()s every cell — integral numbers
    print without a float tail ('42', never pandas' '42.0') and missing cells
    are '' — so the full-run csv the downstream cards receive is the same text
    the browser preview showed."""
    clean = df.astype(object).where(pd.notna(df), "")
    for name in list(clean.columns):
        numeric = pd.to_numeric(clean[name], errors="coerce")
        integral = numeric.notna() & numeric.mod(1).eq(0) & numeric.abs().lt(2**53)
        if integral.any():
            clean.loc[integral, name] = numeric[integral].astype("int64")
    return clean.to_csv(index=False)


def _resolve_chart_columns(df, x, ys):
    headers = [str(c) for c in df.columns]
    x_col = x if x in headers else (headers[0] if headers else "")
    numeric_cols = [
        h
        for h in headers
        if h != x_col
        and df[h].dropna().astype(str).str.strip().ne("").any()
        and df[h].dropna().astype(str).str.strip().ne("").map(lambda v: _finite(v) is not None).all()
    ]
    picked = [c for c in ys if c != x_col and c in headers]
    if not picked:
        picked = [numeric_cols[0] if numeric_cols else next((h for h in headers if h != x_col), x_col)]
    return x_col, picked


def _chart_reply(df, kind, p, max_rows, fullrun):
    """shared/chartAtomic.ts's prepare, mirrored on the FULL table (the browser card
    computes the same shape over its ≤10k preview; the unit tests compare the two)."""
    x_req = p.get("x") or ""
    ys_req = _split_list(p.get("y"))
    agg = (p.get("agg") or "sum").strip().lower()
    x_col, y_cols = _resolve_chart_columns(df, x_req, ys_req)
    if not x_col:
        raise ValueError("Chart: the table has no columns to draw")
    # Both axes read as strings with NaN already blanked (a raw pandas cell would
    # str() as 'nan' and parse back as a float NaN — a gap must stay None).
    value_cols = [df[c].astype(object).where(pd.notna(df[c]), "").map(lambda v: str(v)) for c in y_cols]
    x_series = df[x_col].astype(object).where(pd.notna(df[x_col]), "").map(lambda v: str(v))
    row_count = int(len(df))
    base = {"ok": True, "kind": kind[6:], "xCol": x_col, "yCols": y_cols, "rowCount": row_count}

    def series_out(labels, per_series):
        return [{"name": y_cols[i], "values": per_series[i]} for i in range(len(y_cols))]

    def natural_sorted(labels):
        non_empty = [v for v in labels if v.strip() != ""]
        if non_empty and all(_finite(v) is not None for v in non_empty):
            return sorted(labels, key=lambda v: _finite(v))
        return sorted(labels)

    def agg_values(values, fn):
        if fn == "count":
            return len(values)
        if not values:
            return None
        if fn == "avg":
            return sum(values) / len(values)
        if fn == "min":
            return min(values)
        if fn == "max":
            return max(values)
        return sum(values)

    if kind == "chart_line" and agg == "none":
        if row_count <= CHART_POINT_CAP:
            per = []
            for col in value_cols:
                vals = [_finite(v) if str(v).strip() != "" else None for v in col]
                per.append([round(n, 3) if n is not None else None for n in vals])
            out = {**base, "labels": x_series.tolist(), "series": series_out(None, per), "capped": False}
            return _finalize_chart(out, df, max_rows, fullrun)
        size = -(-row_count // CHART_POINT_CAP)
        labels, per = [], [[] for _ in y_cols]
        for start in range(0, row_count, size):
            end = min(row_count, start + size)
            labels.append(x_series.iloc[start])
            for i, col in enumerate(value_cols):
                nums = [n for n in (_finite(v) for v in col.iloc[start:end]) if n is not None]
                per[i].append(round(agg_values(nums, "avg"), 3) if nums else None)
        out = {**base, "labels": labels, "series": series_out(None, per), "capped": True, "droppedCount": row_count}
        return _finalize_chart(out, df, max_rows, fullrun)

    fn = agg if agg != "none" else "sum"
    if fn not in ("sum", "avg", "count", "min", "max"):
        fn = "sum"
    order, buckets = [], []
    for _ in y_cols:
        buckets.append({})
    for i in range(row_count):
        label = x_series.iloc[i]
        if label.strip() == "":
            continue
        if label not in buckets[0]:
            order.append(label)
            for b in buckets:
                b[label] = []
        for j, col in enumerate(value_cols):
            n = _finite(col.iloc[i]) if str(col.iloc[i]).strip() != "" else None
            if n is not None:
                buckets[j][label].append(n)

    def total(label):
        return sum(agg_values(buckets[j].get(label, []), fn) or 0 for j in range(len(y_cols)))

    labels = list(order)
    capped = False
    dropped = None
    cap = PIE_MAX_SLICES if kind == "chart_pie" else CHART_POINT_CAP
    if kind == "chart_line":
        cap = CHART_POINT_CAP
    if len(order) > cap:
        keep_n = cap - 1 if kind == "chart_pie" else cap
        ranked = sorted(order, key=lambda v: total(v), reverse=True)
        kept = ranked[:keep_n]
        tail = ranked[keep_n:]
        labels = natural_sorted(kept)
        capped = True
        dropped = len(tail)
        series_values = []
        for j in range(len(y_cols)):
            values = [round(agg_values(buckets[j].get(label, []), fn), 3) if buckets[j].get(label) else None for label in labels]
            other = [n for label in tail for n in buckets[j].get(label, [])]
            values.append(round(agg_values(other, fn), 3) if other else None)
            series_values.append(values)
        out = {**base, "labels": labels + ["(other)"], "series": series_out(None, series_values), "capped": True, "droppedCount": dropped}
        return _finalize_chart(out, df, max_rows, fullrun)

    labels = natural_sorted(labels)
    series_values = []
    for j in range(len(y_cols)):
        series_values.append(
            [round(agg_values(buckets[j].get(label, []), fn), 3) if buckets[j].get(label) else None for label in labels]
        )
    out = {**base, "labels": labels, "series": series_out(None, series_values), "capped": False}
    return _finalize_chart(out, df, max_rows, fullrun)


def _finalize_chart(out, df, max_rows, fullrun):
    clean = df.astype(object).where(pd.notna(df), None)
    out["columns"] = [str(c) for c in df.columns]
    out["rows"] = clean.head(max_rows).to_dict(orient="records")
    if fullrun:
        out["csv"] = None  # a chart node's draw data is the summary; nothing full flows on
        out["maxrssKb"] = int(resource.getrusage(resource.RUSAGE_SELF).ru_maxrss)
    return out


def handle_atom(request: dict) -> dict:
    kind = request.get("kind") or ""
    params = request.get("params") or {}
    max_rows = int(request.get("maxRows") or 10_000)
    fullrun = bool(request.get("fullrun"))
    try:
        if kind == "read":
            df = _df_source(request)
            if request.get("csv") is None and request.get("data") is None:
                return {"ok": False, "error": "nothing to read: give csv or data"}
            out = _table_reply(df, max_rows, fullrun)
            if fullrun:
                out["maxrssKb"] = int(resource.getrusage(resource.RUSAGE_SELF).ru_maxrss)
            return out
        if kind in CHART_KINDS:
            df = _df_source(request)
            out = _chart_reply(df, kind, params, max_rows, fullrun)
            return out
        if kind == "table":
            # A DataPipe card: its declared source IS the read step, then the op.
            df = _df_source(request)
            op = params.get("op") or ""
            columns = (params.get("columns") or "").strip()
            if op and not (op == "select" and columns == ""):
                if op not in ATOM_OPS:
                    return {"ok": False, "error": f"unsupported in full run: table op {op}"}
                df = globals()[f"_op_{op}"](df, params)
            out = _table_reply(df, max_rows, fullrun)
            if fullrun:
                out["maxrssKb"] = int(resource.getrusage(resource.RUSAGE_SELF).ru_maxrss)
            return out
        if kind in ATOM_OPS:
            df = _df_source(request)
            df = globals()[f"_op_{kind}"](df, params)
            out = _table_reply(df, max_rows, fullrun)
            if fullrun:
                out["maxrssKb"] = int(resource.getrusage(resource.RUSAGE_SELF).ru_maxrss)
            return out
        return {"ok": False, "error": f"unsupported in full run: {kind}"}
    except (ValueError, KeyError) as error:
        return {"ok": False, "error": str(error)}
    except Exception as error:  # the reply IS the error report — never crash the worker
        return {
            "ok": False,
            "error": "".join(traceback.format_exception_only(type(error), error)).strip(),
        }


if __name__ == "__main__":
    main()
