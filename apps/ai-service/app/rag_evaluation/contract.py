"""Stable fingerprint of the retrieval, grounding and safety contract."""

from __future__ import annotations

import hashlib
import inspect
import json

from app.services.verticals.healthcare.agent import rag_generator
from app.services.verticals.healthcare.agent.medical_safety import POLICY_VERSION
from app.services.verticals.healthcare import rag_service


def _normalized_source(value) -> str:
    return "\n".join(
        line.rstrip() for line in inspect.getsource(value).splitlines()
    )


def rag_contract_fingerprint() -> str:
    payload = {
        "retrieval_policy_version": rag_service.RAG_RETRIEVAL_POLICY_VERSION,
        "generation_prompt_version": rag_service.RAG_GENERATION_PROMPT_VERSION,
        "admin_prompt_version": rag_generator.ADMIN_RAG_PROMPT_VERSION,
        "safety_policy_version": POLICY_VERSION,
        "embedding_model": rag_service.EMBED_MODEL,
        "chunking_versions": [
            rag_service.CHUNKING_VERSION,
            rag_service.SHARED_CHUNKING_VERSION,
        ],
        "admin_top_k": rag_service.ADMIN_TOP_K,
        "admin_min_relevance": rag_service.ADMIN_MIN_RELEVANCE,
        "search_sql": "\n".join(
            line.rstrip()
            for line in rag_service._GOVERNED_SEARCH_SQL.splitlines()
        ),
        "chunking": _normalized_source(rag_service.chunk_text),
        "retrieval": _normalized_source(rag_service.search_knowledge),
        "citation_validation": _normalized_source(
            rag_service.validate_citations
        ),
        "generic_prompt": "\n".join(
            line.rstrip() for line in rag_service._SYSTEM_PROMPT.splitlines()
        ),
        "admin_prompt": "\n".join(
            line.rstrip() for line in rag_generator._SYSTEM.splitlines()
        ),
    }
    canonical = json.dumps(
        payload,
        ensure_ascii=False,
        sort_keys=True,
        separators=(",", ":"),
    ).encode("utf-8")
    return hashlib.sha256(canonical).hexdigest()
