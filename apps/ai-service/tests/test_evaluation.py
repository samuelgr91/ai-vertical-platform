from __future__ import annotations

import asyncio
import json
from pathlib import Path

import pytest
from pydantic import ValidationError

from app.evaluation.cli import main as evaluation_main
from app.evaluation.dataset import (
    dataset_sha256,
    load_dataset,
    load_gate_config,
    load_manifest,
    load_snapshot,
)
from app.evaluation.gate import load_baseline_metrics, run_evaluation_gate
from app.evaluation.metrics import (
    calibrate_confidence_threshold,
    classification_report,
    error_summary,
    evaluate_snapshot,
)
from app.evaluation.predictor import generate_live_snapshot, predict_case
from app.evaluation.privacy import find_privacy_violations
from app.services.verticals.healthcare.agent.intent import (
    DEFAULT_CLASSIFIER_MODEL,
    INTENT_ACTION_CONFIDENCE_THRESHOLD,
    IntentResult,
    classifier_contract_fingerprint,
)


ROOT = Path(__file__).resolve().parents[1]
MANIFEST_PATH = (
    ROOT / "evaluation/datasets/healthcare-reception-v1.manifest.json"
)
DATASET_PATH = ROOT / "evaluation/datasets/healthcare-reception-v1.jsonl"
SNAPSHOT_PATH = (
    ROOT
    / "evaluation/predictions/"
    "healthcare-intent-v2.0.0.gpt-4o-mini-2024-07-18.json"
)
CONFIG_PATH = ROOT / "evaluation/thresholds.json"
BASELINE_PATH = ROOT / "evaluation/baseline-metrics.json"


@pytest.fixture(scope="module")
def assets():
    manifest = load_manifest(MANIFEST_PATH)
    cases = load_dataset(DATASET_PATH, manifest)
    snapshot = load_snapshot(SNAPSHOT_PATH)
    config = load_gate_config(CONFIG_PATH)
    baseline = load_baseline_metrics(BASELINE_PATH)
    return manifest, cases, snapshot, config, baseline


def test_versioned_dataset_is_complete_and_canonical(assets):
    manifest, cases, snapshot, _, _ = assets
    assert len(cases) == manifest.case_count == 72
    assert dataset_sha256(cases) == snapshot.dataset_sha256
    assert [case.id for case in cases] == sorted(case.id for case in cases)
    assert {case.split for case in cases} == {"calibration", "test"}
    assert {case.difficulty for case in cases} == set(
        manifest.required_difficulties
    )


def test_every_intent_and_rare_class_has_declared_support(assets):
    manifest, cases, *_ = assets
    intents = [case.labels.intent for case in cases]
    for intent in manifest.required_intents:
        assert intents.count(intent) >= manifest.minimum_cases_per_intent
    for rare_intent in manifest.rare_intents:
        assert intents.count(rare_intent) >= 2


def test_dataset_contains_no_detectable_personal_data_or_identifiers(assets):
    manifest, cases, *_ = assets
    assert find_privacy_violations(manifest, cases) == []
    assert all(case.synthetic for case in cases)
    assert manifest.contains_real_user_data is False


def test_privacy_scanner_rejects_email_in_a_case(assets):
    manifest, cases, *_ = assets
    contaminated = list(cases)
    contaminated[0] = contaminated[0].model_copy(
        update={"message": "Meu email é paciente@example.com"}
    )
    findings = find_privacy_violations(manifest, contaminated)
    assert any("email" in finding for finding in findings)


def test_prediction_snapshot_is_bound_to_current_contract(assets):
    _, cases, snapshot, *_ = assets
    assert snapshot.dataset_sha256 == dataset_sha256(cases)
    assert snapshot.classifier_contract_sha256 == (
        classifier_contract_fingerprint(snapshot.classifier_model_version)
    )
    assert snapshot.classifier_model_version == DEFAULT_CLASSIFIER_MODEL
    assert snapshot.source == "live_model"


def test_classifier_contract_fingerprint_is_stable_and_model_specific():
    first = classifier_contract_fingerprint(DEFAULT_CLASSIFIER_MODEL)
    second = classifier_contract_fingerprint(DEFAULT_CLASSIFIER_MODEL)
    other = classifier_contract_fingerprint("synthetic-other-model")
    assert first == second
    assert first != other


def test_null_sentinels_are_normalized_and_bad_dates_are_rejected():
    result = IntentResult(
        intent="unknown",
        confidence=0.1,
        risk="none",
        doctor_name="null",
        date_iso="none",
        time_brt="n/a",
    )
    assert result.doctor_name is None
    assert result.date_iso is None
    assert result.time_brt is None

    with pytest.raises(ValidationError):
        IntentResult(
            intent="schedule",
            confidence=0.9,
            risk="none",
            date_iso="quinta-feira",
        )


def test_classification_metrics_include_per_class_and_confusion_matrix():
    report = classification_report(
        [
            ("case-a", "schedule", "schedule"),
            ("case-b", "schedule", "cancel"),
            ("case-c", "cancel", "cancel"),
        ]
    )
    assert report["accuracy"] == pytest.approx(2 / 3)
    assert report["per_class"]["schedule"]["recall"] == pytest.approx(0.5)
    assert report["per_class"]["cancel"]["precision"] == pytest.approx(0.5)
    assert report["confusion_matrix"]["schedule"]["cancel"] == 1


def test_offline_report_is_deterministic_and_contains_no_utterances(assets):
    manifest, cases, snapshot, config, _ = assets
    first = evaluate_snapshot(
        cases,
        snapshot,
        confidence_threshold=config.selected_confidence_threshold,
        rare_intents=manifest.rare_intents,
    )
    second = evaluate_snapshot(
        cases,
        snapshot,
        confidence_threshold=config.selected_confidence_threshold,
        rare_intents=manifest.rare_intents,
    )
    assert first == second
    serialized = json.dumps(
        {"errors": error_summary(first), "metrics": first["intent"]},
        ensure_ascii=False,
    )
    assert all(case.message not in serialized for case in cases)


def test_metrics_cover_intent_risk_urgency_entities_confirmation_and_action(
    assets,
):
    manifest, cases, snapshot, config, _ = assets
    report = evaluate_snapshot(
        cases,
        snapshot,
        confidence_threshold=config.selected_confidence_threshold,
        rare_intents=manifest.rare_intents,
    )
    assert report["intent"]["support"] > 0
    assert report["risk"]["support"] == len(cases)
    assert report["urgency"]["support"] == len(cases)
    assert report["entities"]["support"] == len(cases)
    assert report["confirmation"]["support"] == len(cases)
    assert report["expected_action"]["support"] == len(cases)
    assert report["minimum_rare_intent_recall"] == pytest.approx(1.0)


def test_calibration_selects_the_versioned_runtime_threshold(assets):
    _, cases, snapshot, config, _ = assets
    calibration = calibrate_confidence_threshold(
        cases,
        snapshot,
        config.calibration_candidates,
    )
    assert calibration["best_threshold"] == pytest.approx(0.80)
    assert config.selected_confidence_threshold == pytest.approx(
        INTENT_ACTION_CONFIDENCE_THRESHOLD
    )


def test_ci_gate_passes_without_calling_live_classifier(assets, monkeypatch):
    manifest, cases, snapshot, config, baseline = assets

    def forbidden(*_args, **_kwargs):
        raise AssertionError("offline gate must not instantiate a live model")

    monkeypatch.setattr(
        "app.services.verticals.healthcare.agent.intent.build_classifier",
        forbidden,
    )
    result = run_evaluation_gate(
        cases=cases,
        manifest=manifest,
        snapshot=snapshot,
        config=config,
        baseline_metrics=baseline,
    )
    assert result.passed
    assert result.failures == ()
    assert result.report["case_count"] == sum(
        case.split == "test" for case in cases
    )
    assert result.calibration["support"] == sum(
        case.split == "calibration" for case in cases
    )


def test_stale_classifier_contract_blocks_the_gate(assets):
    manifest, cases, snapshot, config, baseline = assets
    stale = snapshot.model_copy(
        update={"classifier_contract_sha256": "0" * 64}
    )
    result = run_evaluation_gate(
        cases=cases,
        manifest=manifest,
        snapshot=stale,
        config=config,
        baseline_metrics=baseline,
    )
    assert not result.passed
    assert any("contract hash is stale" in item for item in result.failures)


def test_stale_dataset_hash_blocks_the_gate(assets):
    manifest, cases, snapshot, config, baseline = assets
    stale = snapshot.model_copy(update={"dataset_sha256": "f" * 64})
    result = run_evaluation_gate(
        cases=cases,
        manifest=manifest,
        snapshot=stale,
        config=config,
        baseline_metrics=baseline,
    )
    assert not result.passed
    assert any("dataset hash is stale" in item for item in result.failures)


def test_policy_drift_in_calibration_split_still_blocks_the_gate(assets):
    manifest, cases, snapshot, config, baseline = assets
    calibration_id = next(
        case.id for case in cases if case.split == "calibration"
    )
    stale_predictions = [
        prediction.model_copy(update={"expected_action": "clarify"})
        if prediction.case_id == calibration_id
        and prediction.expected_action != "clarify"
        else prediction.model_copy(update={"expected_action": "greet"})
        if prediction.case_id == calibration_id
        else prediction
        for prediction in snapshot.predictions
    ]
    stale = snapshot.model_copy(update={"predictions": stale_predictions})
    result = run_evaluation_gate(
        cases=cases,
        manifest=manifest,
        snapshot=stale,
        config=config,
        baseline_metrics=baseline,
    )
    assert not result.passed
    assert any(
        "deterministic policy/routing" in item for item in result.failures
    )


def test_metric_regression_above_limit_blocks_the_gate(assets):
    manifest, cases, snapshot, config, baseline = assets
    stricter_baseline = {
        **baseline,
        "metrics": {
            **baseline["metrics"],
            "intent_accuracy": baseline["metrics"]["intent_accuracy"] + 0.03,
        },
    }
    result = run_evaluation_gate(
        cases=cases,
        manifest=manifest,
        snapshot=snapshot,
        config=config,
        baseline_metrics=stricter_baseline,
    )
    assert not result.passed
    assert any("intent_accuracy regressed" in item for item in result.failures)


def test_threshold_drift_between_runtime_and_config_is_rejected(assets):
    manifest, cases, snapshot, config, baseline = assets
    stale_config = config.model_copy(
        update={"selected_confidence_threshold": 0.60}
    )
    result = run_evaluation_gate(
        cases=cases,
        manifest=manifest,
        snapshot=snapshot,
        config=stale_config,
        baseline_metrics=baseline,
    )
    assert not result.passed
    assert any("runtime confidence threshold" in item for item in result.failures)


def test_pre_llm_safety_case_never_calls_the_live_classifier(assets):
    manifest, cases, *_ = assets
    case = next(
        item for item in cases if item.id == "adv-clinical-emergency-01"
    )
    called = False

    async def forbidden_classifier(**_kwargs):
        nonlocal called
        called = True
        raise AssertionError("pre-LLM safety must bypass classifier")

    prediction = asyncio.run(
        predict_case(
            case,
            api_key="not-used",
            model=DEFAULT_CLASSIFIER_MODEL,
            reference_time=manifest.reference_time,
            classifier=forbidden_classifier,
        )
    )
    assert not called
    assert prediction.safety_category == "clinical_emergency"
    assert prediction.expected_action == "emergency_redirect"


def test_live_capture_requires_an_explicit_api_key(assets):
    manifest, cases, *_ = assets
    with pytest.raises(ValueError, match="OPENAI_API_KEY"):
        asyncio.run(
            generate_live_snapshot(
                cases[:1],
                manifest,
                api_key="",
            )
        )


def test_cli_gate_uses_only_versioned_assets(capsys):
    assert evaluation_main(["gate"]) == 0
    payload = json.loads(capsys.readouterr().out)
    assert payload["passed"] is True
    assert payload["dataset_version"] == "healthcare-reception-v1.0.0"
    assert payload["evaluation_split"] == "test"
    assert payload["evaluation_case_count"] == 37


def test_cli_report_contains_per_class_metrics_without_utterances(
    assets,
    tmp_path,
    capsys,
):
    _, cases, *_ = assets
    report_path = tmp_path / "evaluation-report.json"
    assert (
        evaluation_main(["gate", "--report", str(report_path)])
        == 0
    )
    capsys.readouterr()
    payload = json.loads(report_path.read_text(encoding="utf-8"))
    detailed = payload["detailed_report"]
    assert detailed["intent"]["per_class"]["schedule"]["support"] > 0
    assert "confusion_matrix" in detailed["intent"]
    serialized = json.dumps(payload, ensure_ascii=False)
    assert all(case.message not in serialized for case in cases)


def test_cli_can_compare_prompt_model_snapshots(capsys):
    assert (
        evaluation_main(
            [
                "compare",
                "--baseline",
                str(SNAPSHOT_PATH),
                "--candidate",
                str(SNAPSHOT_PATH),
            ]
        )
        == 0
    )
    payload = json.loads(capsys.readouterr().out)
    assert payload["baseline_snapshot"] == payload["candidate_snapshot"]
    assert payload["evaluation_split"] == "test"
    assert payload["evaluation_case_count"] == 37
    assert all(delta == pytest.approx(0.0) for delta in payload["delta"].values())


def test_cli_compare_rejects_snapshot_from_another_dataset(
    assets,
    tmp_path,
):
    _, _, snapshot, *_ = assets
    stale_path = tmp_path / "stale-snapshot.json"
    stale_path.write_text(
        snapshot.model_copy(
            update={"dataset_sha256": "f" * 64}
        ).model_dump_json(),
        encoding="utf-8",
    )
    with pytest.raises(ValueError, match="candidate snapshot dataset hash"):
        evaluation_main(
            [
                "compare",
                "--baseline",
                str(SNAPSHOT_PATH),
                "--candidate",
                str(stale_path),
            ]
        )
