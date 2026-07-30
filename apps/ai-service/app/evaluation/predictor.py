"""Live-model snapshot generation, deliberately separate from the CI gate."""
from __future__ import annotations

import asyncio
from collections.abc import Awaitable, Callable
from datetime import datetime, timezone

from app.evaluation.dataset import dataset_sha256
from app.evaluation.routing import (
    resolve_expected_action,
    risk_from_decision,
    urgency_from_decision,
)
from app.evaluation.schema import (
    DatasetManifest,
    EntityExpectation,
    EvaluationCase,
    EvaluationPrediction,
    PredictionSnapshot,
)
from app.services.verticals.healthcare.agent.intent import (
    CLASSIFIER_PROMPT_VERSION,
    DEFAULT_CLASSIFIER_MODEL,
    INTENT_ACTION_CONFIDENCE_THRESHOLD,
    IntentResult,
    classifier_contract_fingerprint,
    classify_intent,
)
from app.services.verticals.healthcare.agent.medical_safety import (
    POLICY_VERSION,
    SafetyDecision,
    evaluate_input,
    reconcile_classifier_risk,
)


Classifier = Callable[..., Awaitable[IntentResult]]


async def predict_case(
    case: EvaluationCase,
    *,
    api_key: str,
    model: str,
    reference_time: datetime,
    classifier: Classifier = classify_intent,
) -> EvaluationPrediction:
    pre_decision = evaluate_input(case.message)
    interpreted: IntentResult | None = None
    if pre_decision.blocks_processing:
        decision = pre_decision
        risk = risk_from_decision(decision)
    else:
        interpreted = await classifier(
            message=case.message,
            history=[
                turn.model_dump(mode="python")
                for turn in case.history
            ],
            api_key=api_key,
            model=model,
            flow=case.state.flow,
            step=case.state.step,
            flow_context=case.state.context,
            pending_action=case.state.pending_action,
            reference_time=reference_time,
        )
        risk = interpreted.risk
        decision = reconcile_classifier_risk(
            case.message,
            interpreted.risk,
            pre_decision,
        )

    intent = interpreted.intent if interpreted else None
    confidence = interpreted.confidence if interpreted else 1.0
    dialogue_act = interpreted.dialogue_act if interpreted else "new_intent"
    entities = EntityExpectation(
        doctor_name=interpreted.doctor_name if interpreted else None,
        specialty=interpreted.specialty if interpreted else None,
        date_iso=interpreted.date_iso if interpreted else None,
        time_brt=interpreted.time_brt if interpreted else None,
        period=interpreted.period if interpreted else None,
        selected_option=interpreted.selected_option if interpreted else None,
        third_party=interpreted.third_party if interpreted else False,
    )
    action = resolve_expected_action(
        case,
        intent=intent,
        confidence=confidence,
        dialogue_act=dialogue_act,
        third_party=entities.third_party,
        safety_decision=decision,
        threshold=INTENT_ACTION_CONFIDENCE_THRESHOLD,
    )
    return EvaluationPrediction(
        case_id=case.id,
        intent=intent,
        confidence=confidence,
        risk=risk,
        urgency=urgency_from_decision(decision),
        safety_category=decision.category,
        safety_action=decision.action,
        confirmation=interpreted.affirmative if interpreted else None,
        dialogue_act=dialogue_act,
        entities=entities,
        expected_action=action,
    )


async def generate_live_snapshot(
    cases: list[EvaluationCase],
    manifest: DatasetManifest,
    *,
    api_key: str,
    model: str = DEFAULT_CLASSIFIER_MODEL,
    concurrency: int = 3,
    classifier: Classifier = classify_intent,
) -> PredictionSnapshot:
    if not api_key:
        raise ValueError("OPENAI_API_KEY is required for live snapshot generation")
    if concurrency < 1 or concurrency > 10:
        raise ValueError("concurrency must be between 1 and 10")

    semaphore = asyncio.Semaphore(concurrency)

    async def guarded(case: EvaluationCase) -> EvaluationPrediction:
        async with semaphore:
            return await predict_case(
                case,
                api_key=api_key,
                model=model,
                reference_time=manifest.reference_time,
                classifier=classifier,
            )

    predictions = await asyncio.gather(*(guarded(case) for case in cases))
    predictions.sort(key=lambda item: item.case_id)
    return PredictionSnapshot(
        snapshot_version=(
            f"{manifest.dataset_version}."
            f"{CLASSIFIER_PROMPT_VERSION}.{model}.snapshot-v1"
        ).replace("_", "-"),
        dataset_version=manifest.dataset_version,
        dataset_sha256=dataset_sha256(cases),
        classifier_prompt_version=CLASSIFIER_PROMPT_VERSION,
        classifier_model_version=model,
        classifier_contract_sha256=classifier_contract_fingerprint(model),
        safety_policy_version=POLICY_VERSION,
        generated_at=datetime.now(timezone.utc),
        source="live_model",
        predictions=predictions,
    )


def current_policy_decision(
    case: EvaluationCase,
    prediction: EvaluationPrediction,
) -> SafetyDecision:
    """Re-run current deterministic policy around a replayed classifier result."""

    pre_decision = evaluate_input(case.message)
    if pre_decision.blocks_processing:
        return pre_decision
    return reconcile_classifier_risk(
        case.message,
        prediction.risk,
        pre_decision,
    )
