"""Audio transcription (Whisper) and accent analysis (Whisper verbose + GPT-4o text)."""
from __future__ import annotations

import base64
import io
import json

from fastapi import APIRouter, HTTPException
from openai import AsyncOpenAI
from pydantic import BaseModel

from app.config import get_settings
from app.security import INTERNAL_ERROR_MESSAGE

router = APIRouter(tags=["Audio"])

_LANGUAGE_NAMES = {
    "pt": "Brazilian Portuguese", "en": "English", "es": "Spanish",
    "fr": "French", "de": "German", "it": "Italian", "ja": "Japanese",
    "zh": "Chinese", "ko": "Korean", "ru": "Russian",
}

_VERBATIM_PROMPT = (
    "Transcribe verbatim, preserving the speaker's actual words. "
    "Keep colloquial contractions exactly as spoken: gonna, wanna, gotta, ain't, "
    "'em, 'cause, kinda, lemme, gimme, dunno, y'all. "
    "Keep filler words and disfluencies: um, uh, like, you know, I mean. "
    "Preserve grammatical errors and non-standard forms exactly — do NOT correct them. "
    "Para português: mantenha né, tá, pra, pro, tô, tava, ó, vamo, cê, ce, "
    "e gírias exatamente como faladas. Não corrija erros gramaticais."
)


_ANALYSIS_PROMPT = """\
You are an expert English pronunciation coach. A student whose native language is \
"{native_lang}" spoke English. Whisper transcribed it as: "{transcript}"

Based on common phoneme and rhythm challenges for {native_lang} speakers producing English, \
infer likely pronunciation issues from the words in the transcript.

Return ONLY a valid JSON object — no markdown, no extra text:
{{
  "accent": "<e.g. 'Brazilian Portuguese accent in English'>",
  "fluency_score": <integer 1-10>,
  "pronunciation_notes": "<2-3 specific sounds/patterns to improve, in Portuguese, name the phoneme>",
  "positive_feedback": "<1-2 genuine strengths, in Portuguese>"
}}"""


class TranscribeRequest(BaseModel):
    audio_base64: str
    filename: str = "audio.ogg"
    tenant_id: str
    contact_id: str


class TranscribeResponse(BaseModel):
    transcript: str
    language: str | None = None
    duration: float | None = None


class AnalyzeRequest(BaseModel):
    audio_base64: str
    filename: str = "audio.ogg"
    tenant_id: str
    contact_id: str


class AccentAnalysis(BaseModel):
    transcript: str
    accent: str
    fluency_score: int
    pronunciation_notes: str
    positive_feedback: str


@router.post("/transcribe", response_model=TranscribeResponse)
async def transcribe_audio(req: TranscribeRequest):
    """Transcribe a base64-encoded audio file via Whisper."""
    settings = get_settings()
    if not settings.OPENAI_API_KEY:
        raise HTTPException(status_code=503, detail="OpenAI API key not configured")

    try:
        audio_bytes = base64.b64decode(req.audio_base64)
    except Exception:
        raise HTTPException(status_code=422, detail="Invalid base64 audio data")

    try:
        client = AsyncOpenAI(api_key=settings.OPENAI_API_KEY)
        buf = io.BytesIO(audio_bytes)
        buf.name = req.filename
        resp = await client.audio.transcriptions.create(
            model="whisper-1",
            file=buf,
            response_format="verbose_json",
            prompt=_VERBATIM_PROMPT,
            temperature=0,
        )
        return TranscribeResponse(
            transcript=resp.text,
            language=getattr(resp, "language", None),
            duration=getattr(resp, "duration", None),
        )
    except Exception as exc:
        raise HTTPException(status_code=500, detail=INTERNAL_ERROR_MESSAGE) from exc


@router.post("/analyze", response_model=AccentAnalysis)
async def analyze_audio(req: AnalyzeRequest):
    """Transcribe via Whisper verbose then analyze accent/pronunciation via GPT-4o text."""
    settings = get_settings()
    if not settings.OPENAI_API_KEY:
        raise HTTPException(status_code=503, detail="OpenAI API key not configured")

    try:
        audio_bytes = base64.b64decode(req.audio_base64)
    except Exception:
        raise HTTPException(status_code=422, detail="Invalid base64 audio data")

    client = AsyncOpenAI(api_key=settings.OPENAI_API_KEY)

    # Step 1: Whisper verbose — transcript + language + per-segment confidence
    try:
        buf = io.BytesIO(audio_bytes)
        buf.name = req.filename
        whisper_resp = await client.audio.transcriptions.create(
            model="whisper-1",
            file=buf,
            response_format="verbose_json",
        )
    except Exception as exc:
        raise HTTPException(status_code=500, detail=INTERNAL_ERROR_MESSAGE) from exc

    transcript = whisper_resp.text or ""
    language_code = getattr(whisper_resp, "language", "pt") or "pt"
    native_lang = _LANGUAGE_NAMES.get(language_code, language_code)

    # Step 2: GPT-4o text — pedagogical analysis from transcript + native language
    prompt = _ANALYSIS_PROMPT.format(native_lang=native_lang, transcript=transcript)
    try:
        gpt_resp = await client.chat.completions.create(
            model="gpt-4o",
            messages=[{"role": "user", "content": prompt}],
            temperature=0.3,
            max_tokens=400,
        )
    except Exception as exc:
        raise HTTPException(status_code=500, detail=INTERNAL_ERROR_MESSAGE) from exc

    raw = gpt_resp.choices[0].message.content or ""
    clean = raw.strip()
    if clean.startswith("```"):
        clean = clean.split("```", 2)[1]
        if clean.startswith("json"):
            clean = clean[4:]
    clean = clean.strip().rstrip("`").strip()

    try:
        data = json.loads(clean)
    except json.JSONDecodeError:
        data = {
            "accent": f"{native_lang} accent in English",
            "fluency_score": 5,
            "pronunciation_notes": "Análise detalhada indisponível no momento.",
            "positive_feedback": "Parabéns por praticar inglês em áudio!",
        }

    return AccentAnalysis(
        transcript=transcript,
        accent=data.get("accent", f"{native_lang} accent"),
        fluency_score=int(data.get("fluency_score", 5)),
        pronunciation_notes=data.get("pronunciation_notes", ""),
        positive_feedback=data.get("positive_feedback", ""),
    )
