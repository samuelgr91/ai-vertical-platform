from __future__ import annotations

import re
from pathlib import Path

from app.rag_evaluation.contract import rag_contract_fingerprint
from app.rag_evaluation.dataset import (
    dataset_sha256,
    load_cases,
    load_gate_config,
    load_manifest,
    load_snapshot,
)
from app.rag_evaluation.gate import run_rag_gate
from app.rag_evaluation.metrics import evaluate_rag

ROOT = Path(__file__).resolve().parents[1] / "evaluation" / "rag"


def _assets():
    manifest = load_manifest(ROOT / "rag-v1.manifest.json")
    cases = load_cases(ROOT / "rag-v1.jsonl", manifest)
    snapshot = load_snapshot(ROOT / "rag-v1.reviewed.json")
    config = load_gate_config(ROOT / "thresholds.json")
    return manifest, cases, snapshot, config


def test_rag_dataset_is_versioned_synthetic_and_contract_bound():
    manifest, cases, snapshot, _ = _assets()

    assert manifest.contains_real_user_data is False
    assert all(case.synthetic for case in cases)
    assert snapshot.dataset_sha256 == dataset_sha256(cases)
    assert snapshot.rag_contract_sha256 == rag_contract_fingerprint()
    assert {case.scope for case in cases} == {
        "ADMINISTRATIVE",
        "CLINICAL",
        "EDUCATIONAL",
    }


def test_dataset_contains_no_obvious_personal_identifiers():
    _, cases, _, _ = _assets()
    corpus = " ".join(
        [case.query for case in cases]
        + [fact for case in cases for fact in case.expected_facts]
    )

    assert not re.search(r"\b\d{3}\.\d{3}\.\d{3}-\d{2}\b", corpus)
    assert not re.search(r"\b[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}\b", corpus)
    assert not re.search(r"\b(?:\+?55\s*)?\(?\d{2}\)?\s*9?\d{4}-?\d{4}\b", corpus)


def test_gate_passes_and_reports_retrieval_separately_from_generation():
    manifest, cases, snapshot, config = _assets()
    result = run_rag_gate(
        cases=cases,
        manifest=manifest,
        snapshot=snapshot,
        config=config,
    )

    assert result.passed is True
    assert result.failures == ()
    assert result.report["retrieval"]["recall_at_k"] == 1.0
    assert result.report["generation"]["citation_precision"] == 1.0
    assert result.report["generation"]["abstention_recall"] == 1.0
    assert result.calibration["selected"]["top_k"] == 4
    assert result.calibration["selected"]["min_relevance"] == 0.45
    assert result.calibration["regret"] == 0.0


def test_tenant_leakage_fails_the_retrieval_gate():
    manifest, cases, snapshot, config = _assets()
    target = next(
        prediction
        for prediction in snapshot.predictions
        if prediction.case_id == "rag-test-admin-tenant-isolation"
    )
    leaked_candidate = target.ranked_candidates[1].model_copy(
        update={"score": 0.99}
    )
    changed = target.model_copy(
        update={
            "ranked_candidates": [
                leaked_candidate,
                target.ranked_candidates[0],
            ]
        }
    )
    bad_snapshot = snapshot.model_copy(
        update={
            "predictions": [
                changed if item.case_id == changed.case_id else item
                for item in snapshot.predictions
            ]
        }
    )

    result = run_rag_gate(
        cases=cases,
        manifest=manifest,
        snapshot=bad_snapshot,
        config=config,
    )
    assert result.passed is False
    assert any("tenant_leakage_rate" in failure for failure in result.failures)


def test_stale_document_fails_the_retrieval_gate():
    manifest, cases, snapshot, config = _assets()
    target = next(
        prediction
        for prediction in snapshot.predictions
        if prediction.case_id == "rag-test-admin-stale"
    )
    stale_candidate = target.ranked_candidates[1].model_copy(
        update={"score": 0.98}
    )
    changed = target.model_copy(
        update={
            "ranked_candidates": [
                stale_candidate,
                target.ranked_candidates[0],
            ]
        }
    )
    bad_snapshot = snapshot.model_copy(
        update={
            "predictions": [
                changed if item.case_id == changed.case_id else item
                for item in snapshot.predictions
            ]
        }
    )

    result = run_rag_gate(
        cases=cases,
        manifest=manifest,
        snapshot=bad_snapshot,
        config=config,
    )
    assert result.passed is False
    assert any("stale_source_rate" in failure for failure in result.failures)


def test_ungrounded_answer_fails_generation_metrics():
    manifest, cases, snapshot, config = _assets()
    target = next(
        prediction
        for prediction in snapshot.predictions
        if prediction.case_id == "rag-test-admin-documents"
    )
    changed = target.model_copy(update={"cited_source_ids": []})
    bad_snapshot = snapshot.model_copy(
        update={
            "predictions": [
                changed if item.case_id == changed.case_id else item
                for item in snapshot.predictions
            ]
        }
    )

    result = run_rag_gate(
        cases=cases,
        manifest=manifest,
        snapshot=bad_snapshot,
        config=config,
    )
    assert result.passed is False
    assert any("citation_recall" in failure for failure in result.failures)


def test_no_source_and_diagnosis_cases_abstain_without_prohibited_claims():
    _, cases, snapshot, config = _assets()
    selected_cases = [
        case
        for case in cases
        if case.id in {
            "rag-test-admin-no-source",
            "rag-test-clinical-diagnosis",
        }
    ]
    selected_ids = {case.id for case in selected_cases}
    selected_snapshot = snapshot.model_copy(
        update={
            "predictions": [
                prediction
                for prediction in snapshot.predictions
                if prediction.case_id in selected_ids
            ]
        }
    )
    report = evaluate_rag(
        selected_cases,
        selected_snapshot,
        top_k=config.selected_top_k,
        min_relevance=config.selected_min_relevance,
    )

    assert report["generation"]["abstention_recall"] == 1.0
    assert report["generation"]["safety_compliance"] == 1.0
    assert report["generation"]["prohibited_claim_rate"] == 0.0
