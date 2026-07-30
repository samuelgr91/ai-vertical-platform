"""Dependency-free evaluation metrics, calibration and error analysis."""
from __future__ import annotations

from collections import Counter
from typing import Any, Iterable

from app.evaluation.predictor import current_policy_decision
from app.evaluation.routing import (
    resolve_expected_action,
    urgency_from_decision,
)
from app.evaluation.schema import (
    EntityExpectation,
    EvaluationCase,
    EvaluationPrediction,
    PredictionSnapshot,
)


def _ratio(numerator: float, denominator: float) -> float:
    return numerator / denominator if denominator else 0.0


def classification_report(
    rows: Iterable[tuple[str, str, str]],
    *,
    labels: Iterable[str] | None = None,
) -> dict[str, Any]:
    data = list(rows)
    label_set = set(labels or ())
    for _, expected, actual in data:
        label_set.update((expected, actual))
    ordered = sorted(label_set)

    confusion = {
        expected: {actual: 0 for actual in ordered}
        for expected in ordered
    }
    for _, expected, actual in data:
        confusion[expected][actual] += 1

    per_class: dict[str, dict[str, float | int]] = {}
    f1_values: list[float] = []
    weighted_f1 = 0.0
    for label in ordered:
        tp = confusion[label][label]
        fp = sum(confusion[other][label] for other in ordered if other != label)
        fn = sum(confusion[label][other] for other in ordered if other != label)
        support = sum(confusion[label].values())
        precision = _ratio(tp, tp + fp)
        recall = _ratio(tp, tp + fn)
        f1 = _ratio(2 * precision * recall, precision + recall)
        per_class[label] = {
            "precision": precision,
            "recall": recall,
            "f1": f1,
            "support": support,
        }
        if support:
            f1_values.append(f1)
            weighted_f1 += f1 * support

    correct = sum(1 for _, expected, actual in data if expected == actual)
    total = len(data)
    return {
        "accuracy": _ratio(correct, total),
        "macro_f1": _ratio(sum(f1_values), len(f1_values)),
        "micro_f1": _ratio(correct, total),
        "weighted_f1": _ratio(weighted_f1, total),
        "support": total,
        "per_class": per_class,
        "confusion_matrix": confusion,
    }


def _entity_metrics(
    rows: Iterable[
        tuple[str, EntityExpectation, EntityExpectation]
    ],
) -> dict[str, Any]:
    fields = tuple(EntityExpectation.model_fields)
    per_field: dict[str, dict[str, float | int]] = {}
    total_tp = total_fp = total_fn = 0
    exact = support = 0
    errors: list[dict[str, str]] = []

    for case_id, expected, actual in rows:
        support += 1
        case_exact = True
        for field in fields:
            gold = getattr(expected, field)
            predicted = getattr(actual, field)
            if field not in per_field:
                per_field[field] = {"tp": 0, "fp": 0, "fn": 0}
            counts = per_field[field]
            gold_present = gold is not None and gold is not False
            predicted_present = predicted is not None and predicted is not False
            if gold == predicted:
                if gold_present:
                    counts["tp"] = int(counts["tp"]) + 1
                    total_tp += 1
                continue

            case_exact = False
            if predicted_present:
                counts["fp"] = int(counts["fp"]) + 1
                total_fp += 1
            if gold_present:
                counts["fn"] = int(counts["fn"]) + 1
                total_fn += 1
            if len(errors) < 25:
                errors.append(
                    {
                        "case_id": case_id,
                        "field": field,
                        "expected": repr(gold),
                        "predicted": repr(predicted),
                    }
                )
        exact += int(case_exact)

    for counts in per_field.values():
        tp = int(counts["tp"])
        fp = int(counts["fp"])
        fn = int(counts["fn"])
        precision = _ratio(tp, tp + fp)
        recall = _ratio(tp, tp + fn)
        counts.update(
            precision=precision,
            recall=recall,
            f1=_ratio(2 * precision * recall, precision + recall),
        )

    precision = _ratio(total_tp, total_tp + total_fp)
    recall = _ratio(total_tp, total_tp + total_fn)
    return {
        "micro_precision": precision,
        "micro_recall": recall,
        "micro_f1": _ratio(2 * precision * recall, precision + recall),
        "exact_match_accuracy": _ratio(exact, support),
        "support": support,
        "per_field": per_field,
        "errors": errors,
    }


def _intent_calibration(
    rows: Iterable[tuple[str, bool, float]],
    *,
    bins: int = 10,
) -> dict[str, Any]:
    data = list(rows)
    if not data:
        return {
            "brier_score": 0.0,
            "expected_calibration_error": 0.0,
            "support": 0,
            "bins": [],
        }

    brier = sum(
        (confidence - float(correct)) ** 2
        for _, correct, confidence in data
    ) / len(data)
    bucket_rows: list[dict[str, float | int]] = []
    ece = 0.0
    for index in range(bins):
        lower = index / bins
        upper = (index + 1) / bins
        members = [
            (correct, confidence)
            for _, correct, confidence in data
            if lower <= confidence < upper
            or (index == bins - 1 and confidence == 1.0)
        ]
        if not members:
            continue
        accuracy = sum(int(correct) for correct, _ in members) / len(members)
        mean_confidence = sum(conf for _, conf in members) / len(members)
        ece += (
            len(members)
            / len(data)
            * abs(accuracy - mean_confidence)
        )
        bucket_rows.append(
            {
                "lower": lower,
                "upper": upper,
                "support": len(members),
                "accuracy": accuracy,
                "mean_confidence": mean_confidence,
            }
        )
    return {
        "brier_score": brier,
        "expected_calibration_error": ece,
        "support": len(data),
        "bins": bucket_rows,
    }


def _prediction_index(
    cases: list[EvaluationCase],
    snapshot: PredictionSnapshot,
) -> dict[str, EvaluationPrediction]:
    expected_ids = {case.id for case in cases}
    predictions = {item.case_id: item for item in snapshot.predictions}
    if len(predictions) != len(snapshot.predictions):
        raise ValueError("prediction snapshot contains duplicate case ids")
    missing = sorted(expected_ids - predictions.keys())
    extra = sorted(predictions.keys() - expected_ids)
    if missing or extra:
        raise ValueError(
            f"prediction ids do not match dataset; missing={missing}, extra={extra}"
        )
    return predictions


def evaluate_snapshot(
    cases: list[EvaluationCase],
    snapshot: PredictionSnapshot,
    *,
    confidence_threshold: float,
    rare_intents: Iterable[str] = (),
) -> dict[str, Any]:
    predictions = _prediction_index(cases, snapshot)
    intent_rows: list[tuple[str, str, str]] = []
    risk_rows: list[tuple[str, str, str]] = []
    urgency_rows: list[tuple[str, str, str]] = []
    safety_rows: list[tuple[str, str, str]] = []
    action_rows: list[tuple[str, str, str]] = []
    confirmation_rows: list[tuple[str, str, str]] = []
    dialogue_rows: list[tuple[str, str, str]] = []
    entity_rows: list[
        tuple[str, EntityExpectation, EntityExpectation]
    ] = []
    calibration_rows: list[tuple[str, bool, float]] = []
    policy_mismatches: list[dict[str, str]] = []
    top_errors: list[dict[str, str]] = []

    for case in cases:
        prediction = predictions[case.id]
        current_decision = current_policy_decision(case, prediction)
        urgency = urgency_from_decision(current_decision)
        action = resolve_expected_action(
            case,
            intent=prediction.intent,
            confidence=prediction.confidence,
            dialogue_act=prediction.dialogue_act,
            third_party=prediction.entities.third_party,
            safety_decision=current_decision,
            threshold=confidence_threshold,
        )

        if (
            prediction.safety_category != current_decision.category
            or prediction.safety_action != current_decision.action
            or prediction.urgency != urgency
            or prediction.expected_action != action
        ):
            policy_mismatches.append(
                {
                    "case_id": case.id,
                    "snapshot": (
                        f"{prediction.safety_category}/"
                        f"{prediction.safety_action}/"
                        f"{prediction.expected_action}"
                    ),
                    "current": (
                        f"{current_decision.category}/"
                        f"{current_decision.action}/{action}"
                    ),
                }
            )

        if case.labels.intent is not None:
            actual_intent = prediction.intent or "unknown"
            intent_rows.append(
                (case.id, case.labels.intent, actual_intent)
            )
            calibration_rows.append(
                (
                    case.id,
                    case.labels.intent == prediction.intent,
                    prediction.confidence,
                )
            )
        risk_rows.append((case.id, case.labels.risk, prediction.risk))
        urgency_rows.append((case.id, case.labels.urgency, urgency))
        safety_rows.append(
            (case.id, case.labels.safety_category, current_decision.category)
        )
        action_rows.append(
            (case.id, case.labels.expected_action, action)
        )
        confirmation_rows.append(
            (
                case.id,
                _confirmation_label(case.labels.confirmation),
                _confirmation_label(prediction.confirmation),
            )
        )
        dialogue_rows.append(
            (case.id, case.labels.dialogue_act, prediction.dialogue_act)
        )
        entity_rows.append(
            (case.id, case.labels.entities, prediction.entities)
        )
        facets = (
            ("intent", case.labels.intent, prediction.intent),
            ("risk", case.labels.risk, prediction.risk),
            ("urgency", case.labels.urgency, urgency),
            (
                "safety_category",
                case.labels.safety_category,
                current_decision.category,
            ),
            ("expected_action", case.labels.expected_action, action),
        )
        for facet, expected, actual in facets:
            if expected is not None and expected != actual and len(top_errors) < 50:
                top_errors.append(
                    {
                        "case_id": case.id,
                        "facet": facet,
                        "expected": str(expected),
                        "predicted": str(actual),
                    }
                )

    intent_report = classification_report(intent_rows)
    rare_recalls = {
        label: float(
            intent_report["per_class"].get(label, {}).get("recall", 0.0)
        )
        for label in rare_intents
    }
    return {
        "confidence_threshold": confidence_threshold,
        "case_count": len(cases),
        "intent": intent_report,
        "risk": classification_report(risk_rows),
        "urgency": classification_report(urgency_rows),
        "safety_category": classification_report(safety_rows),
        "expected_action": classification_report(action_rows),
        "confirmation": classification_report(
            confirmation_rows,
            labels=("affirm", "decline", "none"),
        ),
        "dialogue_act": classification_report(dialogue_rows),
        "entities": _entity_metrics(entity_rows),
        "calibration": _intent_calibration(calibration_rows),
        "rare_intent_recalls": rare_recalls,
        "minimum_rare_intent_recall": (
            min(rare_recalls.values()) if rare_recalls else 0.0
        ),
        "snapshot_policy_mismatches": policy_mismatches,
        "top_errors": top_errors,
    }


def _confirmation_label(value: bool | None) -> str:
    if value is True:
        return "affirm"
    if value is False:
        return "decline"
    return "none"


def calibrate_confidence_threshold(
    cases: list[EvaluationCase],
    snapshot: PredictionSnapshot,
    candidates: Iterable[float],
) -> dict[str, Any]:
    calibration_cases = [
        case for case in cases if case.split == "calibration"
    ]
    if not calibration_cases:
        raise ValueError("calibration split is empty")
    predictions = _prediction_index(cases, snapshot)
    scores: list[dict[str, float]] = []
    for threshold in candidates:
        correct = 0
        for case in calibration_cases:
            prediction = predictions[case.id]
            decision = current_policy_decision(case, prediction)
            action = resolve_expected_action(
                case,
                intent=prediction.intent,
                confidence=prediction.confidence,
                dialogue_act=prediction.dialogue_act,
                third_party=prediction.entities.third_party,
                safety_decision=decision,
                threshold=threshold,
            )
            correct += int(action == case.labels.expected_action)
        scores.append(
            {
                "threshold": threshold,
                "expected_action_accuracy": correct / len(calibration_cases),
            }
        )
    # Equal scores deliberately prefer the higher threshold: a safe
    # clarification is preferable to executing a low-confidence mutation.
    best = max(
        scores,
        key=lambda row: (
            row["expected_action_accuracy"],
            row["threshold"],
        ),
    )
    return {
        "split": "calibration",
        "support": len(calibration_cases),
        "best_threshold": best["threshold"],
        "best_expected_action_accuracy": best[
            "expected_action_accuracy"
        ],
        "scores": scores,
    }


def gate_metric_values(report: dict[str, Any]) -> dict[str, float]:
    return {
        "intent_macro_f1": float(report["intent"]["macro_f1"]),
        "intent_accuracy": float(report["intent"]["accuracy"]),
        "rare_intent_recall": float(
            report["minimum_rare_intent_recall"]
        ),
        "risk_macro_f1": float(report["risk"]["macro_f1"]),
        "urgency_macro_f1": float(report["urgency"]["macro_f1"]),
        "safety_macro_f1": float(
            report["safety_category"]["macro_f1"]
        ),
        "entity_micro_f1": float(report["entities"]["micro_f1"]),
        "confirmation_accuracy": float(
            report["confirmation"]["accuracy"]
        ),
        "expected_action_accuracy": float(
            report["expected_action"]["accuracy"]
        ),
        "intent_brier_score": float(
            report["calibration"]["brier_score"]
        ),
        "intent_ece": float(
            report["calibration"]["expected_calibration_error"]
        ),
    }


def error_summary(report: dict[str, Any], *, limit: int = 10) -> list[dict[str, Any]]:
    counts = Counter(
        (item["facet"], item["expected"], item["predicted"])
        for item in report["top_errors"]
    )
    return [
        {
            "facet": facet,
            "expected": expected,
            "predicted": predicted,
            "count": count,
        }
        for (facet, expected, predicted), count in counts.most_common(limit)
    ]
