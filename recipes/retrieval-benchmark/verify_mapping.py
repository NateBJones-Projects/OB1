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
