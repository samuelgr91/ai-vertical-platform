# Offline evaluation and calibration

Point 10 adds a reproducible quality gate for the healthcare receptionist
classifier. CI never calls OpenAI: it replays a reviewed prediction snapshot,
re-runs the current deterministic safety/routing policy and compares the result
with a versioned synthetic dataset.

## Assets

| Asset | Purpose |
| --- | --- |
| `datasets/healthcare-reception-v1.jsonl` | 72 synthetic pt-BR cases |
| `datasets/healthcare-reception-v1.manifest.json` | provenance, fixed clock and coverage contract |
| `predictions/*.json` | reviewed output captured from a pinned model/prompt |
| `thresholds.json` | calibrated action threshold and absolute regression limits |
| `baseline-metrics.json` | accepted metric vector for relative-regression checks |

The dataset contains no production conversation, tenant/contact/message ID,
phone, email, CPF/CNPJ, token or provider payload. Every case is explicitly
marked `synthetic`; the CI gate applies a fail-closed privacy scanner before
scoring.

## Labels and coverage

Each case labels:

- intent;
- raw risk and urgency class;
- deterministic safety category;
- doctor/specialty/date/time/period/option/third-party entities;
- confirmation and dialogue act;
- expected high-level action.

The set includes all 19 classifier intents with at least two examples each,
rare intents, easy, ambiguous, adversarial and multi-turn cases. It has separate
`calibration` and `test` splits and a fixed BRT reference time, so relative
dates do not drift between runs. The threshold is selected only on the 35-case
`calibration` split; regression metrics are then computed only on the disjoint
37-case held-out `test` split. Policy/routing drift is still checked across all
72 cases.

## Commands

From `apps/ai-service`:

```bash
# Deterministic; this is what CI runs. No OPENAI_API_KEY is read.
python -m app.evaluation.cli gate

# Optional detailed JSON with per-class precision/recall/F1, confusion
# matrices and synthetic case IDs for the observed errors.
python -m app.evaluation.cli gate --report /tmp/healthcare-evaluation-report.json

# Compare two reviewed prompt/model snapshots.
python -m app.evaluation.cli compare \
  --baseline evaluation/predictions/old.json \
  --candidate evaluation/predictions/new.json

# Explicit, local-only live capture. Uses only synthetic cases.
python -m app.evaluation.cli capture-live \
  --model gpt-4o-mini-2024-07-18 \
  --concurrency 4 \
  --output evaluation/predictions/candidate.json
```

The live command reads `OPENAI_API_KEY` from local settings but never prints or
stores it. A snapshot contains labels and extracted structured fields only; it
does not duplicate prompts, credentials or real patient data.

## Gate semantics

The gate fails when:

- the dataset, prompt/schema/reconciliation fingerprint or policy version is
  stale;
- a case or prediction is missing/duplicated;
- privacy checks find a prohibited identifier or credential pattern;
- the runtime confidence threshold differs from the calibrated value;
- precision/recall/F1, action/entity/confirmation accuracy, Brier score or ECE
  cross their absolute limits;
- any accepted metric regresses more than the relative budget;
- the selected threshold is worse than the best calibration candidate;
- replayed safety/routing output differs from the current deterministic code.

The selected action threshold is `0.80`. On the calibration split, action
accuracy is tied from `0.00` through `0.80` and falls at `0.85`; the documented
tie-break chooses the highest equally accurate threshold so uncertain
mutations fall back safely.

## Current baseline and known errors

The accepted `healthcare-intent-v2.0.0` /
`gpt-4o-mini-2024-07-18` snapshot records on the held-out test split:

- intent macro-F1: `0.9566`;
- intent accuracy: `0.9355`;
- rare-intent minimum recall: `1.0000`;
- urgency macro-F1: `1.0000`;
- expected-action accuracy: `0.9459`;
- entity micro-F1: `0.7097`;
- Brier score: `0.0839`;
- expected calibration error: `0.0903`.

The report deliberately retains model weaknesses, chiefly copying structured
context into entity fields, one generic unknown/out-of-scope confusion and one
flow-abandonment turn. Additional errors found in the calibration split remain
reviewable in the complete snapshot; labels were not changed to fit the model.
Held-out case IDs and confusion pairs remain visible in the gate output for a
future prompt/model candidate.

This evaluates classification and deterministic routing only. Retrieval and
RAG answer quality belong to Point 11.
