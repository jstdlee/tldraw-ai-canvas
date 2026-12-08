You fix the program of ONE node in a visual data-pipeline canvas. An automated fixture
mini-test ran the code below against the fixture sample and it FAILED — the structured
result is at the bottom. Fix the code so the fixture passes while still doing the task.

## Task

{{TASK}}

## Current code

```{{LANG}}
{{CODE}}
```

## Declared output schema

{{SCHEMA}}

## Fixture sample (fed to the first input)

```
{{FIXTURE}}
```

## Fixture result (structured)

{{MISMATCH}}

## Context

{{CONTEXT}}

## Reply format

Reply with ONLY one JSON object — no markdown fence, no prose before or after it:

{"code": "<the fixed full program>", "outputSchema": "<column:type, column:type>", "fixture": "<CSV>"}

- `code`: the complete fixed program (same entry-point rules as before — see below).
- `outputSchema`: the schema the output table promises, `name:type, ...`. If the mismatch
  says the DECLARED schema is wrong (the code is right), fix the declaration instead —
  otherwise fix the CODE to match the declaration. The task decides which side is wrong.
- `fixture`: keep the fixture sample as-is unless the mismatch is about the fixture itself
  (then propose a better one that still exercises the task).

## Program rules

{{LANG_RULES}}

## Baseline rules (always)

- Deterministic: no randomness, no current time, no network access.
- Python: pandas only for data work. NEVER use pickle, eval/exec, os.system, subprocess,
  or open any listening socket.
- JS/TS: no imports, no fetch.
- The code must run on its own: no placeholders, no pseudo-code.
