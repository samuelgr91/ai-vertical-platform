"""Deterministic CI gate for reviewed classifier prediction snapshots."""
from __future__ import annotations

import json
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from app.evaluation.dataset import dataset_sha256
from app.evaluation.metrics import (
    calibrate_confidence_threshold,
    evaluate_snapshot,
    gate_metric_values,
)
from app.evaluation.privacy import find_privacy_violations
from app.evaluation.schema import (
    DatasetManifest,
    EvaluationCase,
    EvaluationGateConfig,
    PredictionSnapshot,
)
from app.services.verticals.healthcare.agent.intent import (
    CLASSIFIER_PROMPT_VERSION,
    INTENT_ACTION_CONFIDENCE_THRESHOLD,
    classifier_contract_fingerprint,
)
from app.services.verticals.healthcare.agent.medical_safety import POLICY_VERSION


@dataclass(frozen=True)
class GateResult:
    passed: bool
    failures: tuple[str, ...]
    report: dict[str, Any]
    calibration: dict[str, Any]
    metrics: dict[str, float]


def run_evaluation_gate(
    *,
    cases: list[EvaluationCase],
    manifest: DatasetManifest,
    snapshot: PredictionSnapshot,
    config: EvaluationGateConfig,
    baseline_metrics: dict[str, Any] | None = None,
) -> GateResult:
    failures: list[str] = []
    fingerprint = dataset_sha256(cases)
    test_cases = [case for case in cases if case.split == "test"]
    if not test_cases:
        failures.append("test split is empty")

    if snapshot.dataset_version != manifest.dataset_version:
        failures.append("snapshot dataset version does not match manifest")
    if config.dataset_version != manifest.dataset_version:
        failures.append("gate config dataset version does not match manifest")
    if snapshot.dataset_sha256 != fingerprint:
        failures.append("snapshot dataset hash is stale")
    if snapshot.classifier_prompt_version != CLASSIFIER_PROMPT_VERSION:
        failures.append("snapshot prompt version is stale")
    if snapshot.classifier_contract_sha256 != classifier_contract_fingerprint(
        snapshot.classifier_model_version
    ):
        failures.append("snapshot classifier contract hash is stale")
    if snapshot.safety_policy_version != POLICY_VERSION:
        failures.append("snapshot safety policy version is stale")
    if snapshot.predictions != sorted(
        snapshot.predictions,
        key=lambda item: item.case_id,
    ):
        failures.append("snapshot predictions must be sorted by case id")
    if (
        abs(
            config.selected_confidence_threshold
            - INTENT_ACTION_CONFIDENCE_THRESHOLD
        )
        > 1e-9
    ):
        failures.append(
            "runtime confidence threshold differs from calibrated config"
        )

    failures.extend(find_privacy_violations(manifest, cases))

    # Re-evaluate the complete snapshot to detect deterministic policy/routing
    # drift even when a changed case belongs to the calibration split.
    complete_report = evaluate_snapshot(
        cases,
        snapshot,
        confidence_threshold=config.selected_confidence_threshold,
        rare_intents=manifest.rare_intents,
    )
    if complete_report["snapshot_policy_mismatches"]:
        failures.append(
            "snapshot no longer matches current deterministic policy/routing"
        )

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
    report = evaluate_snapshot(
        test_cases,
        test_snapshot,
        confidence_threshold=config.selected_confidence_threshold,
        rare_intents=manifest.rare_intents,
    )
    metrics = gate_metric_values(report)

    minimums = config.minimums.model_dump()
    for metric, minimum in minimums.items():
        if metrics[metric] + 1e-12 < minimum:
            failures.append(
                f"{metric}={metrics[metric]:.6f} below minimum {minimum:.6f}"
            )

    maximums = config.maximums
    for metric, maximum in {
        "intent_brier_score": maximums.intent_brier_score,
        "intent_ece": maximums.intent_ece,
    }.items():
        if metrics[metric] - 1e-12 > maximum:
            failures.append(
                f"{metric}={metrics[metric]:.6f} above maximum {maximum:.6f}"
            )

    calibration = calibrate_confidence_threshold(
        cases,
        snapshot,
        config.calibration_candidates,
    )
    selected_score = next(
        (
            row["expected_action_accuracy"]
            for row in calibration["scores"]
            if abs(
                row["threshold"]
                - config.selected_confidence_threshold
            )
            < 1e-9
        ),
        None,
    )
    if selected_score is None:
        failures.append("selected threshold is absent from calibration candidates")
    else:
        regret = (
            calibration["best_expected_action_accuracy"] - selected_score
        )
        calibration["selected_threshold"] = (
            config.selected_confidence_threshold
        )
        calibration["selected_expected_action_accuracy"] = selected_score
        calibration["regret"] = regret
        if regret - 1e-12 > maximums.calibration_regret:
            failures.append(
                f"calibration regret={regret:.6f} above maximum "
                f"{maximums.calibration_regret:.6f}"
            )

    if baseline_metrics is not None:
        if baseline_metrics.get("dataset_version") != manifest.dataset_version:
            failures.append("baseline dataset version does not match manifest")
        if baseline_metrics.get("dataset_sha256") != fingerprint:
            failures.append("baseline dataset hash is stale")
        if baseline_metrics.get("evaluation_split") != "test":
            failures.append("baseline evaluation split must be test")
        if baseline_metrics.get("evaluation_case_count") != len(test_cases):
            failures.append("baseline evaluation case count is stale")
        _compare_baseline(
            current=metrics,
            baseline=baseline_metrics,
            max_drop=maximums.baseline_metric_drop,
            failures=failures,
        )

    return GateResult(
        passed=not failures,
        failures=tuple(failures),
        report=report,
        calibration=calibration,
        metrics=metrics,
    )


def load_baseline_metrics(path: str | Path) -> dict[str, Any]:
    payload = json.loads(Path(path).read_text(encoding="utf-8"))
    if not isinstance(payload, dict) or not isinstance(payload.get("metrics"), dict):
        raise ValueError("baseline metrics file must contain a metrics object")
    return payload


def _compare_baseline(
    *,
    current: dict[str, float],
    baseline: dict[str, Any],
    max_drop: float,
    failures: list[str],
) -> None:
    baseline_values = baseline["metrics"]
    for metric, current_value in current.items():
        if metric not in baseline_values:
            failures.append(f"baseline is missing metric {metric}")
            continue
        baseline_value = float(baseline_values[metric])
        if metric in {"intent_brier_score", "intent_ece"}:
            regression = current_value - baseline_value
        else:
            regression = baseline_value - current_value
        if regression - 1e-12 > max_drop:
            failures.append(
                f"{metric} regressed by {regression:.6f}; "
                f"maximum allowed is {max_drop:.6f}"
            )
