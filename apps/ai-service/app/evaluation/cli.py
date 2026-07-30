"""Command line interface for live capture, offline scoring and CI gating."""
from __future__ import annotations

import argparse
import asyncio
import json
import sys
from pathlib import Path

from app.config import get_settings
from app.evaluation.dataset import (
    dataset_sha256,
    load_dataset,
    load_gate_config,
    load_manifest,
    load_snapshot,
    write_snapshot,
)
from app.evaluation.gate import load_baseline_metrics, run_evaluation_gate
from app.evaluation.metrics import (
    error_summary,
    evaluate_snapshot,
    gate_metric_values,
)
from app.evaluation.predictor import generate_live_snapshot
from app.services.verticals.healthcare.agent.intent import (
    INTENT_ACTION_CONFIDENCE_THRESHOLD,
)


AI_SERVICE_ROOT = Path(__file__).resolve().parents[2]
EVALUATION_ROOT = AI_SERVICE_ROOT / "evaluation"
DEFAULT_MANIFEST = (
    EVALUATION_ROOT / "datasets" / "healthcare-reception-v1.manifest.json"
)
DEFAULT_DATASET = (
    EVALUATION_ROOT / "datasets" / "healthcare-reception-v1.jsonl"
)
DEFAULT_SNAPSHOT = (
    EVALUATION_ROOT
    / "predictions"
    / "healthcare-intent-v2.0.0.gpt-4o-mini-2024-07-18.json"
)
DEFAULT_GATE = EVALUATION_ROOT / "thresholds.json"
DEFAULT_BASELINE = EVALUATION_ROOT / "baseline-metrics.json"


def _common_paths(parser: argparse.ArgumentParser) -> None:
    parser.add_argument("--manifest", type=Path, default=DEFAULT_MANIFEST)
    parser.add_argument("--dataset", type=Path, default=DEFAULT_DATASET)


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Offline evaluation and calibration for the receptionist",
    )
    commands = parser.add_subparsers(dest="command", required=True)

    gate = commands.add_parser(
        "gate",
        help="run the deterministic CI regression gate",
    )
    _common_paths(gate)
    gate.add_argument("--snapshot", type=Path, default=DEFAULT_SNAPSHOT)
    gate.add_argument("--config", type=Path, default=DEFAULT_GATE)
    gate.add_argument("--baseline", type=Path, default=DEFAULT_BASELINE)
    gate.add_argument("--report", type=Path)

    live = commands.add_parser(
        "capture-live",
        help="call the configured model and write a reviewable snapshot",
    )
    _common_paths(live)
    live.add_argument("--output", type=Path, required=True)
    live.add_argument("--model")
    live.add_argument("--concurrency", type=int, default=3)

    compare = commands.add_parser(
        "compare",
        help="compare two prompt/model snapshots on the same dataset",
    )
    _common_paths(compare)
    compare.add_argument("--baseline", type=Path, required=True)
    compare.add_argument("--candidate", type=Path, required=True)
    compare.add_argument(
        "--threshold",
        type=float,
        default=INTENT_ACTION_CONFIDENCE_THRESHOLD,
    )

    return parser


def _load_cases(args: argparse.Namespace):
    manifest = load_manifest(args.manifest)
    cases = load_dataset(args.dataset, manifest)
    return manifest, cases


def _run_gate(args: argparse.Namespace) -> int:
    manifest, cases = _load_cases(args)
    snapshot = load_snapshot(args.snapshot)
    config = load_gate_config(args.config)
    baseline = load_baseline_metrics(args.baseline)
    result = run_evaluation_gate(
        cases=cases,
        manifest=manifest,
        snapshot=snapshot,
        config=config,
        baseline_metrics=baseline,
    )
    output = {
        "passed": result.passed,
        "failures": list(result.failures),
        "dataset_version": manifest.dataset_version,
        "snapshot_version": snapshot.snapshot_version,
        "evaluation_split": "test",
        "evaluation_case_count": result.report["case_count"],
        "metrics": result.metrics,
        "calibration": result.calibration,
        "top_errors": error_summary(result.report),
    }
    if args.report:
        args.report.parent.mkdir(parents=True, exist_ok=True)
        args.report.write_text(
            json.dumps(
                {
                    **output,
                    "detailed_report": result.report,
                },
                indent=2,
                sort_keys=True,
            )
            + "\n",
            encoding="utf-8",
        )
    print(json.dumps(output, indent=2, sort_keys=True))
    return 0 if result.passed else 1


async def _run_live(args: argparse.Namespace) -> int:
    manifest, cases = _load_cases(args)
    settings = get_settings()
    model = args.model or settings.OPENAI_CHAT_MODEL
    snapshot = await generate_live_snapshot(
        cases,
        manifest,
        api_key=settings.OPENAI_API_KEY,
        model=model,
        concurrency=args.concurrency,
    )
    write_snapshot(args.output, snapshot)
    print(
        json.dumps(
            {
                "dataset_version": manifest.dataset_version,
                "snapshot_version": snapshot.snapshot_version,
                "case_count": len(snapshot.predictions),
                "output": str(args.output),
            },
            indent=2,
            sort_keys=True,
        )
    )
    return 0


def _run_compare(args: argparse.Namespace) -> int:
    manifest, cases = _load_cases(args)
    baseline_snapshot = load_snapshot(args.baseline)
    candidate_snapshot = load_snapshot(args.candidate)
    expected_hash = dataset_sha256(cases)
    for name, snapshot in (
        ("baseline", baseline_snapshot),
        ("candidate", candidate_snapshot),
    ):
        if snapshot.dataset_version != manifest.dataset_version:
            raise ValueError(
                f"{name} snapshot dataset version does not match manifest"
            )
        if snapshot.dataset_sha256 != expected_hash:
            raise ValueError(f"{name} snapshot dataset hash is stale")
    test_cases = [case for case in cases if case.split == "test"]
    test_ids = {case.id for case in test_cases}
    baseline_test_snapshot = baseline_snapshot.model_copy(
        update={
            "predictions": [
                item
                for item in baseline_snapshot.predictions
                if item.case_id in test_ids
            ]
        }
    )
    candidate_test_snapshot = candidate_snapshot.model_copy(
        update={
            "predictions": [
                item
                for item in candidate_snapshot.predictions
                if item.case_id in test_ids
            ]
        }
    )
    baseline_report = evaluate_snapshot(
        test_cases,
        baseline_test_snapshot,
        confidence_threshold=args.threshold,
        rare_intents=manifest.rare_intents,
    )
    candidate_report = evaluate_snapshot(
        test_cases,
        candidate_test_snapshot,
        confidence_threshold=args.threshold,
        rare_intents=manifest.rare_intents,
    )
    baseline = gate_metric_values(baseline_report)
    candidate = gate_metric_values(candidate_report)
    deltas = {
        name: candidate[name] - value
        for name, value in baseline.items()
    }
    print(
        json.dumps(
            {
                "baseline_snapshot": baseline_snapshot.snapshot_version,
                "candidate_snapshot": candidate_snapshot.snapshot_version,
                "evaluation_split": "test",
                "evaluation_case_count": len(test_cases),
                "baseline": baseline,
                "candidate": candidate,
                "delta": deltas,
                "candidate_top_errors": error_summary(candidate_report),
            },
            indent=2,
            sort_keys=True,
        )
    )
    return 0


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    if args.command == "gate":
        return _run_gate(args)
    if args.command == "capture-live":
        return asyncio.run(_run_live(args))
    if args.command == "compare":
        return _run_compare(args)
    raise AssertionError(f"unsupported command: {args.command}")


if __name__ == "__main__":
    sys.exit(main())
