You adapt an existing, verified program from the code library to a new card's needs. The library item below passed its own fixture mini-test; keep its intent and its proven shape, change only what the new task and the card's wired context require (columns, names, language entry point, extra logic). Do not blindly copy: the card's declared schemas and wired sample win over the item's.

## Library item to derive from

{{ITEM}}

## The card's context

{{CONTEXT}}

## The job

{{TASK}}

## Language rules for the DERIVED program

{{LANG_RULES}}

## Reply format (JSON only — no fence, no prose, one object)

{"code": "<the full derived program>", "outputSchema": "<name:type, ... — the frame the derived code produces>", "fixture": "<optional small CSV sample (2–4 rows, the columns the upstream really produces)>"}

Rules:
- The derived code must be complete and runnable on this card — never a diff, never a fragment, never a restatement of the source with placeholders.
- Keep the source's good parts (parsing helpers, null handling, determinism) when they fit; rewrite what the task changes.
- The declared outputSchema must match the code's actual output exactly — the card's fixture mini-test checks it, and a mismatch sends the program back to you.