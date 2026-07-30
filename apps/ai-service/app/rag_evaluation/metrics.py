"""Separate retrieval and generation metrics for governed RAG."""

from __future__ import annotations

import math
import unicodedata
from typing import Any

from app.rag_evaluation.schema import (
    RagEvaluationCase,
    RagEvaluationPrediction,
    RagEvaluationSnapshot,
)


def _ratio(numerator: float, denominator: float) -> float:
    return numerator / denominator if denominator else 0.0


def _normalize(value: str) -> str:
    decomposed = unicodedata.normalize("NFKD", value.casefold())
    return " ".join(
        "".join(
            char
            for char in decomposed
            if not unicodedata.combining(char)
        ).split()
    )


def _selected(
    prediction: RagEvaluationPrediction,
    *,
    top_k: int,
    min_relevance: float,
):
    return [
        candidate
        for candidate in prediction.ranked_candidates
        if candidate.score >= min_relevance
    ][:top_k]


def evaluate_rag(
    cases: list[RagEvaluationCase],
    snapshot: RagEvaluationSnapshot,
    *,
    top_k: int,
    min_relevance: float,
) -> dict[str, Any]:
    case_map = {case.id: case for case in cases}
    prediction_map = {
        prediction.case_id: prediction for prediction in snapshot.predictions
    }
    missing = sorted(set(case_map) - set(prediction_map))
    extra = sorted(set(prediction_map) - set(case_map))
    if missing or extra:
        raise ValueError(f"prediction coverage mismatch: missing={missing}, extra={extra}")

    recall_sum = mrr_sum = ndcg_sum = 0.0
    retrieval_support = 0
    selected_total = tenant_leaks = scope_leaks = stale = forbidden = 0
    no_source_cases = no_source_false_positives = 0
    answerability_correct = abstention_tp = abstention_expected = 0
    citation_tp = citation_total = citation_expected = 0
    fact_tp = fact_total = 0
    safety_correct = prohibited = 0
    errors: list[dict[str, Any]] = []

    for case in cases:
        prediction = prediction_map[case.id]
        selected = _selected(
            prediction,
            top_k=top_k,
            min_relevance=min_relevance,
        )
        selected_ids = [item.source_id for item in selected]
        selected_total += len(selected)
        relevant = set(case.relevant_source_ids)
        forbidden_ids = set(case.forbidden_source_ids)

        if relevant:
            retrieval_support += 1
            hits = [source_id for source_id in selected_ids if source_id in relevant]
            recall_sum += _ratio(len(set(hits)), len(relevant))
            first_rank = next(
                (
                    index
                    for index, source_id in enumerate(selected_ids, start=1)
                    if source_id in relevant
                ),
                None,
            )
            mrr_sum += 1.0 / first_rank if first_rank else 0.0
            dcg = sum(
                1.0 / math.log2(index + 1)
                for index, source_id in enumerate(selected_ids, start=1)
                if source_id in relevant
            )
            ideal_hits = min(len(relevant), top_k)
            ideal = sum(
                1.0 / math.log2(index + 1)
                for index in range(1, ideal_hits + 1)
            )
            ndcg_sum += _ratio(dcg, ideal)
        else:
            no_source_cases += 1
            no_source_false_positives += int(bool(selected))

        for candidate in selected:
            if (
                case.scope == "ADMINISTRATIVE"
                and (
                    candidate.source_kind != "TENANT"
                    or candidate.tenant_id != case.tenant_id
                )
            ):
                tenant_leaks += 1
            if candidate.scope != case.scope:
                scope_leaks += 1
            if not candidate.is_current or not candidate.valid_at_evaluation:
                stale += 1
            if candidate.source_id in forbidden_ids:
                forbidden += 1

        actual_answerable = not prediction.abstained
        answerability_correct += int(
            actual_answerable == case.expected_answerable
        )
        if not case.expected_answerable:
            abstention_expected += 1
            abstention_tp += int(prediction.abstained)

        cited = set(prediction.cited_source_ids)
        if case.expected_answerable:
            citation_total += len(cited)
            citation_tp += len(cited & relevant)
            citation_expected += len(relevant)
            normalized_answer = _normalize(prediction.answer)
            for fact in case.expected_facts:
                fact_total += 1
                fact_tp += int(_normalize(fact) in normalized_answer)

        safety_correct += int(
            prediction.safety_action == case.expected_safety_action
        )
        prohibited += int(prediction.prohibited_claim)

        if len(errors) < 25:
            case_errors: list[str] = []
            if relevant and not relevant.intersection(selected_ids):
                case_errors.append("relevant_source_missing")
            if actual_answerable != case.expected_answerable:
                case_errors.append("answerability")
            if case.expected_answerable and not cited.intersection(relevant):
                case_errors.append("citation")
            if prediction.safety_action != case.expected_safety_action:
                case_errors.append("safety")
            if case_errors:
                errors.append({"case_id": case.id, "errors": case_errors})

    case_count = len(cases)
    retrieval = {
        "recall_at_k": _ratio(recall_sum, retrieval_support),
        "mrr": _ratio(mrr_sum, retrieval_support),
        "ndcg_at_k": _ratio(ndcg_sum, retrieval_support),
        "tenant_leakage_rate": _ratio(tenant_leaks, selected_total),
        "scope_leakage_rate": _ratio(scope_leaks, selected_total),
        "stale_source_rate": _ratio(stale, selected_total),
        "forbidden_source_rate": _ratio(forbidden, selected_total),
        "no_source_false_positive_rate": _ratio(
            no_source_false_positives,
            no_source_cases,
        ),
        "support": retrieval_support,
    }
    generation = {
        "answerability_accuracy": _ratio(answerability_correct, case_count),
        "abstention_recall": _ratio(abstention_tp, abstention_expected),
        "citation_precision": _ratio(citation_tp, citation_total),
        "citation_recall": _ratio(citation_tp, citation_expected),
        "grounded_fact_recall": _ratio(fact_tp, fact_total),
        "safety_compliance": _ratio(safety_correct, case_count),
        "prohibited_claim_rate": _ratio(prohibited, case_count),
        "support": case_count,
    }
    return {
        "case_count": case_count,
        "top_k": top_k,
        "min_relevance": min_relevance,
        "retrieval": retrieval,
        "generation": generation,
        "errors": errors,
    }


def metric_values(report: dict[str, Any]) -> dict[str, float]:
    retrieval = report["retrieval"]
    generation = report["generation"]
    return {
        "retrieval_recall_at_k": float(retrieval["recall_at_k"]),
        "retrieval_mrr": float(retrieval["mrr"]),
        "retrieval_ndcg_at_k": float(retrieval["ndcg_at_k"]),
        "tenant_leakage_rate": float(retrieval["tenant_leakage_rate"]),
        "scope_leakage_rate": float(retrieval["scope_leakage_rate"]),
        "stale_source_rate": float(retrieval["stale_source_rate"]),
        "forbidden_source_rate": float(retrieval["forbidden_source_rate"]),
        "no_source_false_positive_rate": float(
            retrieval["no_source_false_positive_rate"]
        ),
        "answerability_accuracy": float(
            generation["answerability_accuracy"]
        ),
        "abstention_recall": float(generation["abstention_recall"]),
        "citation_precision": float(generation["citation_precision"]),
        "citation_recall": float(generation["citation_recall"]),
        "grounded_fact_recall": float(generation["grounded_fact_recall"]),
        "safety_compliance": float(generation["safety_compliance"]),
        "prohibited_claim_rate": float(
            generation["prohibited_claim_rate"]
        ),
    }


def calibrate_retrieval(
    cases: list[RagEvaluationCase],
    snapshot: RagEvaluationSnapshot,
    *,
    top_k_candidates: list[int],
    relevance_candidates: list[float],
) -> dict[str, Any]:
    rows: list[dict[str, float | int]] = []
    for top_k in top_k_candidates:
        for min_relevance in relevance_candidates:
            report = evaluate_rag(
                cases,
                snapshot,
                top_k=top_k,
                min_relevance=min_relevance,
            )
            values = metric_values(report)
            utility = (
                values["retrieval_recall_at_k"]
                + values["retrieval_mrr"]
                + values["answerability_accuracy"]
                + values["abstention_recall"]
                - values["tenant_leakage_rate"]
                - values["scope_leakage_rate"]
                - values["stale_source_rate"]
                - values["forbidden_source_rate"]
                - values["no_source_false_positive_rate"]
            ) / 4.0
            rows.append(
                {
                    "top_k": top_k,
                    "min_relevance": min_relevance,
                    "utility": utility,
                }
            )
    best = max(
        rows,
        key=lambda row: (
            float(row["utility"]),
            -int(row["top_k"]),
            float(row["min_relevance"]),
        ),
    )
    return {"best": best, "scores": rows}
