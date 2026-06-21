"""Receptionist agent — LangGraph state machine.

LLM classifies intent + entities into structured JSON. Backend tools execute.
Renderer only receives validated payloads. Nothing about scheduling state is
free-form text from the model.

Entrypoint: `run_receptionist`.
"""
from app.services.verticals.healthcare.agent.service import run_receptionist

__all__ = ["run_receptionist"]
