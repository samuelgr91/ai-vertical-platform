"""CLI for the deterministic Point 11 RAG gate."""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

from app.rag_evaluation.dataset import (
    load_cases,
    load_gate_config,
    load_manifest,
    load_snapshot,
)
from app.rag_evaluation.gate import run_rag_gate

ROOT = Path(__file__).resolve().parents[2]
EVALUATION_ROOT = ROOT / "evaluation" / "rag"
DEFAULT_MANIFEST = EVALUATION_ROOT / "rag-v1.manifest.json"
DEFAULT_DATASET = EVALUATION_ROOT / "rag-v1.jsonl"
DEFAULT_SNAPSHOT = EVALUATION_ROOT / "rag-v1.reviewed.json"
DEFAULT_CONFIG = EVALUATION_ROOT / "thresholds.json"


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="Point 11 governed RAG evaluation")
    parser.add_argument("--manifest", type=Path, default=DEFAULT_MANIFEST)
    parser.add_argument("--dataset", type=Path, default=DEFAULT_DATASET)
    parser.add_argument("--snapshot", type=Path, default=DEFAULT_SNAPSHOT)
    parser.add_argument("--config", type=Path, default=DEFAULT_CONFIG)
    parser.add_argument("--report", type=Path)
    return parser


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    manifest = load_manifest(args.manifest)
    cases = load_cases(args.dataset, manifest)
    snapshot = load_snapshot(args.snapshot)
    config = load_gate_config(args.config)
    result = run_rag_gate(
        cases=cases,
        manifest=manifest,
        snapshot=snapshot,
        config=config,
    )
    output = {
        "passed": result.passed,
        "failures": list(result.failures),
        "dataset_version": manifest.dataset_version,
        "evaluation_split": "test",
        "evaluation_case_count": result.report["case_count"],
        "retrieval_metrics": result.report["retrieval"],
        "generation_metrics": result.report["generation"],
        "calibration": result.calibration,
        "errors": result.report["errors"],
    }
    if args.report:
        args.report.parent.mkdir(parents=True, exist_ok=True)
        args.report.write_text(
            json.dumps(output, ensure_ascii=False, indent=2, sort_keys=True)
            + "\n",
            encoding="utf-8",
        )
    print(json.dumps(output, ensure_ascii=False, indent=2, sort_keys=True))
    return 0 if result.passed else 1


if __name__ == "__main__":
    sys.exit(main())
