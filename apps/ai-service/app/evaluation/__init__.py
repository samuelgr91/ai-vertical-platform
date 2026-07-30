"""Offline, reproducible evaluation toolkit for the healthcare receptionist."""

from app.evaluation.dataset import load_dataset, load_manifest, load_snapshot
from app.evaluation.metrics import evaluate_snapshot

__all__ = [
    "evaluate_snapshot",
    "load_dataset",
    "load_manifest",
    "load_snapshot",
]
