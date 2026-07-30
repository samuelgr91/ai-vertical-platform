"""Deterministic Point 11 CI gate."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any

from app.rag_evaluation.contract import rag_contract_fingerprint
from app.rag_evaluation.dataset import dataset_sha256
from app.rag_evaluation.metrics import (
    calibrate_retrieval,
    evaluate_rag,
    metric_values,
)
from app.rag_evaluation.schema import (
    RagDatasetManifest,
    RagEvaluationCase,
    RagEvaluationSnapshot,
    RagGateConfig,
)
from app.services.verticals.healthcare.agent import rag_generator
from app.services.verticals.healthcare.agent.medical_safety import POLICY_VERSION
from app.services.verticals.healthcare import rag_service


@dataclass(frozen=True)
class RagGateResult:
    passed: bool
    failures: tuple[str, ...]
    report: dict[str, Any]
    calibration: dict[str, Any]
    metrics: dict[str, float]


def run_rag_gate(
    *,
    cases: list[RagEvaluationCase],
    manifest: RagDatasetManifest,
    snapshot: RagEvaluationSnapshot,
    config: RagGateConfig,
) -> RagGateResult:
    failures: list[str] = []
    fingerprint = dataset_sha256(cases)
    if snapshot.dataset_version != manifest.dataset_version:
        failures.append("snapshot dataset version is stale")
    if config.dataset_version != manifest.dataset_version:
        failures.append("gate dataset version is stale")
    if snapshot.dataset_sha256 != fingerprint:
        failures.append("snapshot dataset hash is stale")
    if snapshot.rag_contract_sha256 != rag_contract_fingerprint():
        failures.append("snapshot RAG contract hash is stale")
    if (
        snapshot.retrieval_policy_version
        != rag_service.RAG_RETRIEVAL_POLICY_VERSION
    ):
        failures.append("retrieval policy version is stale")
    if (
        snapshot.generation_prompt_version
        != rag_service.RAG_GENERATION_PROMPT_VERSION
    ):
        failures.append("generation prompt version is stale")
    if (
        snapshot.admin_prompt_version
        != rag_generator.ADMIN_RAG_PROMPT_VERSION
    ):
        failures.append("administrative prompt version is stale")
    if snapshot.safety_policy_version != POLICY_VERSION:
        failures.append("medical safety policy version is stale")
    if snapshot.embedding_model != rag_service.EMBED_MODEL:
        failures.append("embedding model differs from runtime")
    if config.selected_top_k != rag_service.ADMIN_TOP_K:
        failures.append("runtime administrative top_k differs from calibration")
    if (
        abs(
            config.selected_min_relevance
            - rag_service.ADMIN_MIN_RELEVANCE
        )
        > 1e-12
    ):
        failures.append(
            "runtime administrative relevance threshold differs from calibration"
        )
    if snapshot.predictions != sorted(
        snapshot.predictions,
        key=lambda prediction: prediction.case_id,
    ):
        failures.append("snapshot predictions must be sorted")

    test_cases = [case for case in cases if case.split == "test"]
    test_ids = {case.id for case in test_cases}
    test_snapshot = snapshot.model_copy(
        update={
            "predictions": [
                prediction
                for prediction in snapshot.predictions
                if prediction.case_id in test_ids
            ]
        }
    )
    report = evaluate_rag(
        test_cases,
        test_snapshot,
        top_k=config.selected_top_k,
        min_relevance=config.selected_min_relevance,
    )
    metrics = metric_values(report)
    for name, minimum in config.minimums.model_dump().items():
        if metrics[name] + 1e-12 < minimum:
            failures.append(
                f"{name}={metrics[name]:.6f} below minimum {minimum:.6f}"
            )
    for name, maximum in {
        key: value
        for key, value in config.maximums.model_dump().items()
        if key != "calibration_regret"
    }.items():
        if metrics[name] - 1e-12 > maximum:
            failures.append(
                f"{name}={metrics[name]:.6f} above maximum {maximum:.6f}"
            )

    calibration_cases = [
        case for case in cases if case.split == "calibration"
    ]
    calibration_ids = {case.id for case in calibration_cases}
    calibration_snapshot = snapshot.model_copy(
        update={
            "predictions": [
                prediction
                for prediction in snapshot.predictions
                if prediction.case_id in calibration_ids
            ]
        }
    )
    calibration = calibrate_retrieval(
        calibration_cases,
        calibration_snapshot,
        top_k_candidates=config.top_k_candidates,
        relevance_candidates=config.relevance_candidates,
    )
    selected = next(
        row
        for row in calibration["scores"]
        if row["top_k"] == config.selected_top_k
        and abs(
            float(row["min_relevance"])
            - config.selected_min_relevance
        )
        < 1e-12
    )
    regret = float(calibration["best"]["utility"]) - float(selected["utility"])
    calibration["selected"] = selected
    calibration["regret"] = regret
    if regret - 1e-12 > config.maximums.calibration_regret:
        failures.append(
            f"calibration_regret={regret:.6f} above maximum "
            f"{config.maximums.calibration_regret:.6f}"
        )

    return RagGateResult(
        passed=not failures,
        failures=tuple(failures),
        report=report,
        calibration=calibration,
        metrics=metrics,
    )
