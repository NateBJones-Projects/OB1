"""The frozen import: Danny Mitchell's files stay byte-identical (FR-002)."""

import hashlib
from pathlib import Path

FOLDER = Path(__file__).resolve().parent.parent

# SHA-256 of each file as it was in open-brain-retrieval-v1.zip
# (ZIP SHA-256 ee89358d0e6bf639119d7b33ccb70f44e1df7bb941ebe5efb3d1822b7c094054).
# BENCHMARK.md is the ZIP's README.md, renamed unchanged.
IMPORTED = {
    "LICENSE": "4d9621c6a725e216915fac6b8b93347286cfd8ec07ca0fe7ee1dec5acf01b888",
    "BENCHMARK.md": "b6d00d80f47391b0eb8150189bbca3981cb5fa0b62ed1e42c85b40c31aa4c9f3",
    "score.py": "e6a14e79617ec7b90249054307b7c79c9553383414e00f046b853538342772c2",
    "test_score.py": "da5195381962076068dc2138e51a8cf06134d023e9f0adc7db67024ae753f594",
    "sample-report.json": "20ee0f9ba8a45d5a27880e5311a03ee1b0022e13453d8fc99bef2594faeb0c4a",
    "fixtures/contract-observations.json": "f86108f34ec2e8aebfecfb52ee5340395ff95ac877baac05d6747c1110afcfec",
    "fixtures/corpus.json": "15f09140605757eb475dfc49d527af0cbd68c7401b40280c9af195dd992afc6d",
    "fixtures/judgments.json": "c18b2f760a36b4004bb26d66ac3e6b60c1d6e37e1df7eb58fdaae885e52a2e5f",
    "fixtures/questions.json": "56ca07d215a44576e9a51c68abecd49f79c8a4e5197d1a4a3716e0f42f5d20cf",
}

MARKER = "Save the following as `verify_mapping.py`"


def sha256_of(relative):
    return hashlib.sha256((FOLDER / relative).read_bytes()).hexdigest()


def readme_code_block():
    """The fenced python block that follows the marker paragraph in BENCHMARK.md."""
    text = (FOLDER / "BENCHMARK.md").read_text(encoding="utf-8")
    after = text[text.index(MARKER):]
    start = after.index("```python\n") + len("```python\n")
    end = after.index("\n```", start)
    return after[start:end] + "\n"


def test_A3_imported_files_keep_their_zip_sha256():
    actual = {name: sha256_of(name) for name in IMPORTED}
    assert actual == IMPORTED


def test_U1_verify_mapping_is_the_benchmark_code_block_verbatim():
    assert (FOLDER / "verify_mapping.py").read_text(encoding="utf-8") == readme_code_block()


# verify_mapping.py as extracted by script from BENCHMARK.md (commit 0742f94b).
VERIFY_MAPPING_SHA256 = "bbbf0424a20dc7d3b7ca1d2fce746b65e857748987e487e5fc9706f4370c850d"


def test_U2_verify_mapping_keeps_its_pinned_sha256():
    assert sha256_of("verify_mapping.py") == VERIFY_MAPPING_SHA256
