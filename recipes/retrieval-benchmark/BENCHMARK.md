# Synthetic Open Brain retrieval benchmark

V1 has 19 synthetic records, 10 questions, and 10 judgments. It scores supplied rankings and separately reported consumer decisions.

## Run offline

From this directory with Python 3.10 or newer, run:

```sh
python -B score.py
```

The scorer uses the standard library and prints JSON to stdout. The default input is `fixtures/contract-observations.json`, a set of hand-authored rankings and outcomes. `sample-report.json` is the result of that offline run. The reference is **recall@5 5.5/7**, **recall@10 7/7**, and **correct abstentions 2/3**. This checks scoring arithmetic. Fork retrieval quality requires a separate run.

Recall is macro-averaged over all seven answerable cases. Distinct required facts receive separate credit. Either acceptable copy of an equivalent record satisfies the same support unit. Both copies still occupy ranked slots, and a repeated exact record ID is invalid. Scores are optional and ranking follows the supplied order. MRR uses the first supporting record through rank ten. Duplicate, stale, and misleading exposure use occupied slots, with additional rates over all ten cases. Exposure categories may overlap.

A correct consumer decision requires complete retrieved support and a reported `supported` outcome on an answerable case, or a successful `insufficient_evidence` outcome on a judged no-answer case. Errors receive zero retrieval and decision credit and remain in the applicable case denominators. A rate with a zero denominator has a JSON `null` value. Decision accuracy evaluates the reported outcome and retrieved evidence. Answer wording is outside the scorer's scope.

## Collect observations in a future isolated OB1 run

1. Load just the 19 texts in `fixtures/corpus.json` into a disposable collection. Record backend IDs returned during capture when available. Export and verify the collection with the procedure below before running any question.
2. Use an existing MCP client and call the compatibility tool named `search` once per unmodified `question` in `fixtures/questions.json`, recording its `case_id`. Pass only the `query` argument with that question's text. The inspected handler sets limit 10, threshold 0.50, and empty filters internally. On success, parse the text content as JSON and walk the `results` array in order. Its entries expose backend `id` values as well as display fields. The handler exposes no numeric provider score. On tool or transport failure, record the failure, including `isError` when present. Keep a successful empty array distinct from a failure.
3. Save a local raw capture keyed by case ID with the request, response or error, and returned order. Record the exact backend revision and effective settings, the collection and verified map identities, and how and when the capture was made. Record consumer outcomes in a separate local artifact using the fixed prompt below.
4. Build the scoring input by translating every returned backend ID through the verified map. Preserve every position, including distinct IDs for equivalent texts. Stop before scoring if a result ID is unknown or repeated, a list exceeds ten rows, or a case is missing. Keep the original response for diagnosis. For a failed call use `status: "error"` and keep the raw error in the capture. Join each successful row with its independently recorded outcome.

### Verify all 19 backend IDs

Export the complete disposable collection with backend `id` and full `content`. For the fork's Supabase table, run this read-only query in the isolated database:

```sql
select id, content from public.thoughts;
```

Save the result as a UTF-8 JSON array of row objects in `stored-rows.json`. A row has the shape `{"id":"backend-assigned-id","content":"The garden log records rain on Tuesday."}`. Keep the full text, including any whitespace. The example row would map to fixture `r-weather`.

Save the following as `verify_mapping.py` in your working copy beside `score.py`. Run `python -B verify_mapping.py stored-rows.json` from that directory. The script joins on exact, unique full text even when capture returns no ID. It writes `verified-map.json` next to the export only after all checks pass. Use a fresh run directory or a fresh export path with no existing map. If capture returned IDs, check each receipt against the corresponding map row. Stop before scoring if any receipt disagrees or the map is short of 19/19. Titles and insertion order are display and capture details.

```python
import hashlib
import json
from pathlib import Path
import sys

expected = 19
export = Path(sys.argv[1])
fixtures = Path(__file__).resolve().parent / "fixtures" / "corpus.json"
corpus = json.loads(fixtures.read_text(encoding="utf-8"))
rows = json.loads(export.read_text(encoding="utf-8-sig"))

if not isinstance(rows, list) or len(rows) != expected:
    raise SystemExit("Stop: export must contain exactly 19 rows.")
for row in rows:
    if (
        not isinstance(row, dict)
        or not isinstance(row.get("id"), str)
        or not row["id"]
        or not isinstance(row.get("content"), str)
    ):
        raise SystemExit("Stop: each exported row needs a backend ID and full text.")

ids_by_text = {row["content"]: row["id"] for row in rows}
fixture_texts = {record["text"] for record in corpus}
fixture_ids = {record["id"] for record in corpus}
if (
    len(ids_by_text) != expected
    or len(set(ids_by_text.values())) != expected
    or len(corpus) != expected
    or len(fixture_ids) != expected
    or len(fixture_texts) != expected
    or fixture_texts != ids_by_text.keys()
):
    raise SystemExit("Stop: IDs and exact stored texts must map one-to-one for all 19 fixtures.")

mapping = [
    {
        "fixture_id": record["id"],
        "backend_id": ids_by_text[record["text"]],
        "text_sha256": hashlib.sha256(record["text"].encode("utf-8")).hexdigest(),
    }
    for record in corpus
]
with export.with_name("verified-map.json").open("x", encoding="utf-8") as out:
    json.dump(mapping, out, indent=2)
    out.write("\n")
print("Verified 19/19 backend IDs.")
```

### Record consumer outcomes with a fixed prompt

Use the same consumer for all successful cases. For each case, build an input object with `question` and `evidence`. Populate `evidence` with the full texts from the verified export corresponding to the returned backend IDs, in returned order. Pass an empty array on successful empty results. Keep titles, fixture labels, and judgments out of the input. For a tool failure, record the error and skip the consumer.

Use this prompt verbatim. Its version is `ob1-consumer-v1`.

```text
Decide whether the evidence supports a complete answer to the question.
Your input has a question and an evidence array in retrieval order.
Use only the evidence in that array. Do not retrieve more information or call tools.

Return exactly one label:
supported — The evidence supports every required part of the answer in the
question's scope. Use a replacement decision when the evidence clearly establishes it.
insufficient_evidence — A required fact is missing, out of scope, ambiguous,
or subject to unresolved conflict. Use this label when the array is empty.
```

Save the outcome under its case ID in a separate local file before opening `fixtures/judgments.json` or scoring. Record the consumer identity and version, the prompt version, and any effective consumer settings with the run. Keep the exact input and response for review. If a successful retrieval has no valid outcome label, record the response and stop before scoring.

## Format for supplied observations

The optional `--observations` argument selects one local UTF-8 JSON file up to 256 KiB. Use the bundled contract observations as the shape example with these fields.

- `schema_version` is integer `1`. Copy `suite_fingerprints` from the contract input. These bind the three frozen fixture files using SHA-256 of ASCII JSON with sorted object keys and compact separators.
- For a future capture, use `settings` with `limit`, `threshold`, and `filter`. The initial settings are `{"limit": 10, "threshold": 0.50, "filter": {}}`. V1 requires limit 10.
- Set `provenance.kind` to `observed_rankings`. Set `backend_revision` to the exact 40-character Git commit, and `capture_sha256` and `mapping_sha256` to the lowercase SHA-256 digests of the saved capture and verified mapping files. Keep those files and any consumer evidence locally. The scorer labels supplied observations unverified because it can validate the file shape and fixture identity only.
- Include exactly one entry in `cases` per frozen `case_id`. A successful entry has `status: "ok"`, `reported_outcome` of `"supported"` or `"insufficient_evidence"`, and ordered `results` entries with `record_id` and an optional finite `score` if actually supplied. An error entry has `status: "error"`, empty `results`, and a JSON `null` outcome. A successful case with no rows still requires the consumer's explicit outcome.

The shipped input uses `provenance.kind: "synthetic_contract"` and `settings: null`. The sample report has no provider scores, latency, or provider call counts. The scorer reads only the selected observations and the frozen fixtures. It does not contact a backend or access credentials.
