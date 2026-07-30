"""Load and validate evaluation assets without contacting external services."""
from __future__ import annotations

import hashlib
import json
from pathlib import Path
from typing import Iterable

from app.evaluation.schema import (
    DatasetManifest,
    EvaluationCase,
    EvaluationGateConfig,
    PredictionSnapshot,
)


def _read_json(path: Path) -> object:
    return json.loads(path.read_text(encoding="utf-8"))


def load_manifest(path: str | Path) -> DatasetManifest:
    return DatasetManifest.model_validate(_read_json(Path(path)))


def load_dataset(
    path: str | Path,
    manifest: DatasetManifest | None = None,
) -> list[EvaluationCase]:
    dataset_path = Path(path)
    cases: list[EvaluationCase] = []
    for line_number, raw_line in enumerate(
        dataset_path.read_text(encoding="utf-8").splitlines(),
        start=1,
    ):
        line = raw_line.strip()
        if not line:
            continue
        try:
            cases.append(EvaluationCase.model_validate_json(line))
        except Exception as exc:
            raise ValueError(
                f"invalid evaluation case at line {line_number}: {exc}"
            ) from exc

    ids = [case.id for case in cases]
    if len(ids) != len(set(ids)):
        duplicates = sorted({item for item in ids if ids.count(item) > 1})
        raise ValueError(f"duplicate evaluation case ids: {duplicates}")
    if ids != sorted(ids):
        raise ValueError("evaluation cases must be sorted by id")

    if manifest is not None:
        _validate_manifest_coverage(cases, manifest)
    return cases


def _validate_manifest_coverage(
    cases: list[EvaluationCase],
    manifest: DatasetManifest,
) -> None:
    if len(cases) != manifest.case_count:
        raise ValueError(
            f"manifest expects {manifest.case_count} cases, found {len(cases)}"
        )
    intents = [case.labels.intent for case in cases if case.labels.intent]
    for intent in manifest.required_intents:
        support = intents.count(intent)
        if support < manifest.minimum_cases_per_intent:
            raise ValueError(
                f"intent {intent!r} has support {support}; "
                f"minimum is {manifest.minimum_cases_per_intent}"
            )
    difficulties = {case.difficulty for case in cases}
    missing = set(manifest.required_difficulties) - difficulties
    if missing:
        raise ValueError(f"missing required difficulties: {sorted(missing)}")
    if not any(case.history for case in cases):
        raise ValueError("dataset must contain multi-turn history")
    if not {case.split for case in cases} == {"calibration", "test"}:
        raise ValueError("dataset must contain calibration and test splits")


def dataset_sha256(cases: Iterable[EvaluationCase]) -> str:
    canonical = json.dumps(
        [case.model_dump(mode="json") for case in cases],
        ensure_ascii=False,
        sort_keys=True,
        separators=(",", ":"),
    ).encode("utf-8")
    return hashlib.sha256(canonical).hexdigest()


def load_snapshot(path: str | Path) -> PredictionSnapshot:
    return PredictionSnapshot.model_validate(_read_json(Path(path)))


def load_gate_config(path: str | Path) -> EvaluationGateConfig:
    return EvaluationGateConfig.model_validate(_read_json(Path(path)))


def write_snapshot(path: str | Path, snapshot: PredictionSnapshot) -> None:
    destination = Path(path)
    destination.parent.mkdir(parents=True, exist_ok=True)
    destination.write_text(
        json.dumps(
            snapshot.model_dump(mode="json"),
            ensure_ascii=False,
            indent=2,
            sort_keys=True,
        )
        + "\n",
        encoding="utf-8",
    )
