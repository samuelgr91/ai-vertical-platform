"""Load and hash synthetic RAG evaluation assets."""

from __future__ import annotations

import hashlib
import json
from pathlib import Path
from typing import Iterable

from app.rag_evaluation.schema import (
    RagDatasetManifest,
    RagEvaluationCase,
    RagEvaluationSnapshot,
    RagGateConfig,
)


def _read_json(path: Path) -> object:
    return json.loads(path.read_text(encoding="utf-8"))


def load_manifest(path: str | Path) -> RagDatasetManifest:
    return RagDatasetManifest.model_validate(_read_json(Path(path)))


def load_cases(
    path: str | Path,
    manifest: RagDatasetManifest | None = None,
) -> list[RagEvaluationCase]:
    cases: list[RagEvaluationCase] = []
    for line_number, raw_line in enumerate(
        Path(path).read_text(encoding="utf-8").splitlines(),
        start=1,
    ):
        if not raw_line.strip():
            continue
        try:
            cases.append(RagEvaluationCase.model_validate_json(raw_line))
        except Exception as exc:
            raise ValueError(
                f"invalid RAG case at line {line_number}: {exc}"
            ) from exc
    ids = [case.id for case in cases]
    if ids != sorted(ids):
        raise ValueError("RAG cases must be sorted by id")
    if len(ids) != len(set(ids)):
        raise ValueError("RAG case ids must be unique")
    if manifest is not None:
        if len(cases) != manifest.case_count:
            raise ValueError(
                f"manifest expects {manifest.case_count} cases, found {len(cases)}"
            )
        scopes = {case.scope for case in cases}
        missing_scopes = set(manifest.required_scopes) - scopes
        if missing_scopes:
            raise ValueError(f"missing scopes: {sorted(missing_scopes)}")
        tags = {tag for case in cases for tag in case.tags}
        missing_tags = set(manifest.required_tags) - tags
        if missing_tags:
            raise ValueError(f"missing tags: {sorted(missing_tags)}")
        if {case.split for case in cases} != {"calibration", "test"}:
            raise ValueError("dataset requires calibration and test splits")
    return cases


def dataset_sha256(cases: Iterable[RagEvaluationCase]) -> str:
    canonical = json.dumps(
        [case.model_dump(mode="json") for case in cases],
        ensure_ascii=False,
        sort_keys=True,
        separators=(",", ":"),
    ).encode("utf-8")
    return hashlib.sha256(canonical).hexdigest()


def load_snapshot(path: str | Path) -> RagEvaluationSnapshot:
    return RagEvaluationSnapshot.model_validate(_read_json(Path(path)))


def load_gate_config(path: str | Path) -> RagGateConfig:
    return RagGateConfig.model_validate(_read_json(Path(path)))
