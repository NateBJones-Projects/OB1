# Retrieval Benchmark

> Danny Mitchell's synthetic retrieval benchmark for Open Brain, plus a one-command live-run harness that scores your own brain.

## What It Does

This recipe measures how well an Open Brain finds the right memories. The benchmark is a 19-record synthetic corpus, 10 questions, frozen judgments and a standard-library scorer. The harness (`live_run.py`) loads the 19 texts into an empty brain, runs the 10 searches through the brain's MCP `search` tool, asks a fixed-prompt consumer model (`ob1-consumer-v1`) whether each result set supports an answer, and scores the observations with the unchanged scorer.

## Credit

The benchmark suite (corpus, questions, judgments, scorer, tests) is by Danny Mitchell (GitHub `dannymitchelldev`), MIT-licensed (see [`LICENSE`](LICENSE)), first shared in upstream issue [#529](https://github.com/NateBJones-Projects/OB1/issues/529). His original description of the benchmark, including the scoring rules, metrics and the manual procedure, is kept as [`BENCHMARK.md`](BENCHMARK.md). The live-run harness is an addition around his suite and does not change it.

## Prerequisites

- A disposable Open Brain you may empty and refill, on Supabase Cloud or on the self-hosted stack. Only Supabase-based brains are supported. Setup guide: [Getting Started](../../docs/01-getting-started.md).
- The brain's remote MCP URL and access key.
- The brain's Supabase URL and service-role key. The harness uses them through the REST API for the empty check, the export, cleanup and wipe.
- Python 3.10 or later (standard library only).
- An OpenRouter API key for the consumer model.

Set these five environment variables (names only; take the values from your own setup):

- `OB1_MCP_URL`
- `OB1_MCP_KEY`
- `SUPABASE_URL`
- `SUPABASE_SERVICE_ROLE_KEY`
- `OPENROUTER_API_KEY`

They can also come from `--env-file PATH` on any subcommand. The env file must be mode 600 (no group or other access) or it is refused. No credential is ever printed, logged or written to a run directory.

## Steps

Run everything from this folder (`recipes/retrieval-benchmark/`).

1. **Check the install offline.** `python3 -B score.py` prints the reference report. It must equal `sample-report.json` (recall@5 5.5/7, recall@10 7/7, correct abstentions 2/3). This checks the scoring arithmetic only.
2. **Set the environment** with the five variables above, or prepare an env file for `--env-file`.
3. **Empty the brain if it is not empty.** `python3 -B live_run.py wipe` shows the target identifier (Cloud project ref or self-hosted `host:port`) and the thought count, and deletes everything only after you type that identifier exactly. Anything else deletes nothing. A brain that is already empty exits 0 without asking.
4. **Run the benchmark.**

   ```text
   python3 -B live_run.py run --run-dir runs/<name> --target cloud|selfhosted \
       --backend-revision <40-char commit> --embedding-model <model> \
       --consumer-model <openrouter model id>
   ```

   Optional: `--consumer-settings JSON` (default `{"max_tokens": 32}`) and `--timeout SECONDS` (per network call, default 60). The run directory must not exist yet; each run gets a fresh one. The command loads the 19 texts, verifies the 19/19 ID map with `verify_mapping.py`, runs the 10 searches, asks the consumer, writes `observations.json` and scores it into `report.json`.
5. **Scan before sharing anything.** `python3 -B live_run.py scan --run-dir runs/<name>` checks every file in the run directory for credentials. It exits 1 and lists files (never the matched text) on any hit.
6. **Return the brain to empty.** `python3 -B live_run.py cleanup --run-dir runs/<name>` deletes exactly the run's 19 rows and checks the brain is empty again.

The run directory holds, in order: `run.json` (run metadata), `load.json`, `stored-rows.json` (REST export), `verified-map.json` (the 19/19 ID map), `capture.json` (raw search responses), `consumer.json` (consumer record), `observations.json` (scorer input), `report.json` (scorer output) and `provenance.md` (human summary). A stop leaves the files written so far in place.

## Expected Outcome

- Offline: the report from `python3 -B score.py` equals `sample-report.json`.
- Live: a scorer report for your own brain (`report.json`) to put next to the published reference below, with the run directory as the evidence.

## Results

| Run | Backend | Embedding model | Recall@5 | Recall@10 | Abstentions | Decisions |
| --- | --- | --- | --- | --- | --- | --- |
| Danny's published run | fork `89bfd05` | `text-embedding-3-small` | 7/7 | 7/7 | 3/3 | 10/10 |
| v1 Cloud | upstream `server/` at `238df6ce` on Supabase Cloud | `openai/text-embedding-3-small` | 7/7 | 7/7 | 3/3 | 9/10 |
| v1 self-hosted | `self-hosted-llm-mcp` on a lean self-hosted Supabase stack | `qwen3-embedding:4b` (Ollama) | 7/7 | 7/7 | 3/3 | 9/10 |

Both v1 runs use the consumer `anthropic/claude-haiku-5.5` through OpenRouter with `--consumer-settings '{"max_tokens": 32, "reasoning": {"enabled": false}, "stop": ["\n"]}'`, and both embed at 1536 dimensions. Their run directories are in `results/v1-cloud/` and `results/v1-selfhosted/`.

- **Decisions 9/10:** both runs miss the same case, `c-exact`. Search ranked the supporting record first, and the consumer answered `insufficient_evidence`. It is a consumer decision, not a retrieval miss, and it was the same on a repeat Cloud run.
- **Result counts differ:** the self-hosted brain returned 56 result rows across the 10 questions, the Cloud brain 22, at the same search threshold. The top-ranked rows are nearly the same, so recall is unchanged, but the consumer reads more rows (see the exposure metrics in each `report.json`).
- **Choosing a consumer:** the prompt asks for exactly one label, and the harness accepts nothing else. Some models add an explanation after the label. `anthropic/claude-sonnet-5.5` did so on every case, and OpenRouter does not let its reasoning be turned off. Haiku with reasoning off and a newline stop sequence returns bare labels.

## Running the tests

The `tests/` folder and `conftest.py` use pytest. From this folder, run:

```bash
python3 -B -m pytest -q
```

pytest is a development-only dependency: install it in your own environment if it is missing. The tests run offline and need no credentials. The live harness and the offline scorer use only the Python standard library. Run the tests on a POSIX filesystem and keep the repository's line endings, because they check Unix file permissions and pinned SHA-256 hashes.

## Troubleshooting

Exit codes: `0` success, `1` a stop or refusal (one-line reason on stderr), `2` usage error.

- **The run refuses because the brain is not empty.** This happens before anything is written. Empty it with `wipe`, then run again.
- **Preflight failure** (missing variable or bad flag, MCP `tools/list` without `capture_thought` and `search`, a bad OpenRouter key, a bad MCP key). The run stops before anything is written to the brain. Fix the setting and run again.
- **The run directory already exists.** Choose a new `--run-dir`.
- **A stop after loading** (failed verification, a search or consumer problem). The 19 rows stay in the brain for diagnosis and nothing is deleted. When you are done, return to empty with `wipe`.
- **`cleanup` reports a non-zero count.** Use `wipe`.
- **The env file is refused.** Run `chmod 600` on it.
