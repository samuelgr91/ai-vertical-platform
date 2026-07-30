"""Tutor de Inglês Virtual router."""
from __future__ import annotations

import asyncio
import io
import json
import os
import re
import tempfile
import time
import uuid
from pathlib import Path

from fastapi import APIRouter, File, Form, HTTPException, UploadFile
from fastapi.responses import FileResponse, StreamingResponse
from openai import AsyncOpenAI
from pydantic import BaseModel

from app.config import get_settings
from app.security import INTERNAL_ERROR_MESSAGE
from app.services.verticals.education.tutor_service import run_tutor
from app.observability import bind_context, observe_agent, structured_log

router = APIRouter(tags=["Tutor de Inglês"])


class HistoryMessage(BaseModel):
    role: str
    content: str


class TutorRequest(BaseModel):
    message: str
    contact_id: str
    tenant_id: str
    conversation_id: str | None = None
    request_id: str | None = None
    history: list[HistoryMessage] = []
    model: str = "gpt-4o-mini"


@router.post("/run")
async def tutor_run(req: TutorRequest):
    """Execute the English tutor agent and return a reply."""
    started = time.perf_counter()
    bind_context(
        request_id=req.request_id,
        message_id=req.request_id,
        conversation_id=req.conversation_id,
        tenant_id=req.tenant_id,
        vertical="EDUCATION",
    )
    settings = get_settings()
    if not settings.OPENAI_API_KEY:
        observe_agent(
            "failure",
            (time.perf_counter() - started) * 1000,
            vertical="EDUCATION",
            error_code="OPENAI_NOT_CONFIGURED",
        )
        raise HTTPException(
            status_code=503,
            detail={
                "code": "OPENAI_NOT_CONFIGURED",
                "stage": "agent_configuration",
                "message": "AI provider is not configured.",
            },
        )

    try:
        result = await run_tutor(
            message=req.message,
            contact_id=req.contact_id,
            tenant_id=req.tenant_id,
            conversation_id=req.conversation_id,
            api_key=settings.OPENAI_API_KEY,
            history=[h.model_dump() for h in req.history],
            model=req.model,
        )
    except Exception as exc:
        duration_ms = (time.perf_counter() - started) * 1000
        observe_agent(
            "failure",
            duration_ms,
            vertical="EDUCATION",
            error_code="AI_AGENT_FAILED",
        )
        structured_log(
            "agent.run.failed",
            "agent_execution",
            "failure",
            level="error",
            error_code="AI_AGENT_FAILED",
            duration_ms=duration_ms,
        )
        raise HTTPException(
            status_code=500,
            detail={
                "code": "AI_AGENT_FAILED",
                "stage": "agent_execution",
                "message": INTERNAL_ERROR_MESSAGE,
            },
        ) from exc

    duration_ms = (time.perf_counter() - started) * 1000
    observe_agent("success", duration_ms, vertical="EDUCATION")
    structured_log(
        "agent.run.completed",
        "agent_execution",
        "success",
        duration_ms=duration_ms,
    )

    return {
        "reply": result.reply,
        "tool_calls": [
            {"tool_name": tc.tool_name, "input": tc.input, "output": tc.output, "status": tc.status}
            for tc in result.tool_calls
        ],
        "model": result.model,
        "tokens_used": result.tokens_used,
    }


# ── Studio (TikTok) endpoint ──────────────────────────────────────────────────


async def _slice_audio(raw: bytes, start: float, end: float) -> bytes:
    """Cut [start, end] seconds out of an MP3 via ffmpeg (re-encoded for accurate cuts)."""
    duration = max(0.05, end - start)
    with tempfile.TemporaryDirectory() as tmp:
        in_path = os.path.join(tmp, "in.mp3")
        out_path = os.path.join(tmp, "out.mp3")
        with open(in_path, "wb") as f:
            f.write(raw)
        proc = await asyncio.create_subprocess_exec(
            "ffmpeg", "-y",
            "-ss", f"{start:.3f}", "-t", f"{duration:.3f}",
            "-i", in_path,
            "-ac", "1", "-ar", "16000", "-b:a", "64k",
            out_path,
            stdout=asyncio.subprocess.DEVNULL,
            stderr=asyncio.subprocess.PIPE,
        )
        _, stderr = await proc.communicate()
        if proc.returncode != 0:
            raise RuntimeError(
                f"ffmpeg slice falhou (rc={proc.returncode}): {stderr.decode(errors='ignore')[-300:]}"
            )
        with open(out_path, "rb") as f:
            return f.read()


@router.post("/studio/slice-audio")
async def slice_audio(
    file: UploadFile = File(...),
    start: float = Form(...),
    end: float = Form(...),
):
    """Return [start, end] seconds of the uploaded audio as MP3 for download."""
    raw = await file.read()
    if not raw:
        raise HTTPException(status_code=422, detail="Empty file")
    if end <= start:
        raise HTTPException(status_code=422, detail="end must be greater than start")

    try:
        clip = await _slice_audio(raw, max(0.0, start), end)
    except Exception as exc:
        raise HTTPException(status_code=500, detail=INTERNAL_ERROR_MESSAGE) from exc

    base = os.path.splitext(file.filename or "audio")[0] or "audio"
    s, e = int(start), int(end)
    out_name = f"{base}_{s:04d}-{e:04d}.mp3"
    return StreamingResponse(
        io.BytesIO(clip),
        media_type="audio/mpeg",
        headers={
            "Content-Disposition": f'attachment; filename="{out_name}"',
            "Content-Length": str(len(clip)),
        },
    )


@router.post("/studio/extract-audio")
async def extract_audio_only(file: UploadFile = File(...)):
    """Extract only the audio track from a video and return it as MP3 for download."""
    raw = await file.read()
    if not raw:
        raise HTTPException(status_code=422, detail="Empty file")

    filename = file.filename or "upload.mp4"
    try:
        audio_bytes, _ = await _extract_audio(raw, filename)
    except Exception as exc:
        raise HTTPException(status_code=500, detail=INTERNAL_ERROR_MESSAGE) from exc

    base = os.path.splitext(filename)[0] or "audio"
    return StreamingResponse(
        io.BytesIO(audio_bytes),
        media_type="audio/mpeg",
        headers={
            "Content-Disposition": f'attachment; filename="{base}.mp3"',
            "Content-Length": str(len(audio_bytes)),
        },
    )


_MIN_SEG_SECONDS = 2.0
_MAX_SEG_SECONDS = 12.0
_WHISPER_MAX_BYTES = 25 * 1024 * 1024  # OpenAI Whisper hard limit
_STUDIO_DEFAULT_TARGET_SEC = 6.0
_STUDIO_DEFAULT_MAX_TOKENS = 90

# Persistent (TTL'd) cache for YouTube-sourced MP4s the frontend needs to play
_STUDIO_CACHE_DIR = Path(tempfile.gettempdir()) / "avp_studio_cache"
_STUDIO_CACHE_DIR.mkdir(parents=True, exist_ok=True)
_STUDIO_CACHE_TTL_SECONDS = 60 * 60  # 1h
_YT_URL_RE = re.compile(
    r"^(https?://)?(www\.|m\.)?(youtube\.com|youtu\.be)/", re.IGNORECASE
)


def _cleanup_studio_cache() -> None:
    now = time.time()
    for p in _STUDIO_CACHE_DIR.glob("*"):
        try:
            if now - p.stat().st_mtime > _STUDIO_CACHE_TTL_SECONDS:
                p.unlink(missing_ok=True)
        except Exception:
            pass


async def _download_youtube(url: str) -> tuple[str, Path, str]:
    """Download a YouTube video as MP4 (<=720p). Returns (video_id, path, title)."""
    _cleanup_studio_cache()
    video_id = uuid.uuid4().hex
    out_path = _STUDIO_CACHE_DIR / f"{video_id}.mp4"
    proc = await asyncio.create_subprocess_exec(
        "yt-dlp",
        "-f",
        "bestvideo[height<=720][ext=mp4]+bestaudio[ext=m4a]/best[height<=720][ext=mp4]/best",
        "--merge-output-format", "mp4",
        "-o", str(out_path),
        "--no-playlist",
        "--no-warnings",
        "--quiet",
        "--print", "after_move:%(title).80s",
        url,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    stdout, stderr = await proc.communicate()
    if proc.returncode != 0 or not out_path.exists():
        raise RuntimeError(
            f"yt-dlp falhou (rc={proc.returncode}): {stderr.decode(errors='ignore')[-300:]}"
        )
    title_line = (stdout.decode(errors="ignore").strip().splitlines() or [""])[0]
    return video_id, out_path, title_line or "youtube"


async def _extract_audio(
    raw: bytes,
    src_filename: str,
    *,
    start_seconds: float = 0.0,
    end_seconds: float | None = None,
) -> tuple[bytes, str]:
    """Extract a compact audio track (mono 16kHz mp3 64kbps) via ffmpeg.

    If start_seconds > 0 or end_seconds is set, only that range is processed.
    Returns (audio_bytes, audio_filename).
    """
    with tempfile.TemporaryDirectory() as tmp:
        in_path = os.path.join(tmp, src_filename)
        out_path = os.path.join(tmp, "audio.mp3")
        with open(in_path, "wb") as f:
            f.write(raw)

        args = ["ffmpeg", "-y"]
        if start_seconds and start_seconds > 0:
            args += ["-ss", f"{start_seconds:.3f}"]
        if end_seconds is not None and end_seconds > 0:
            args += ["-to", f"{end_seconds:.3f}"]
        args += ["-i", in_path, "-vn", "-ac", "1", "-ar", "16000", "-b:a", "64k", out_path]

        proc = await asyncio.create_subprocess_exec(
            *args,
            stdout=asyncio.subprocess.DEVNULL,
            stderr=asyncio.subprocess.PIPE,
        )
        _, stderr = await proc.communicate()
        if proc.returncode != 0:
            raise RuntimeError(
                f"ffmpeg falhou (rc={proc.returncode}): {stderr.decode(errors='ignore')[-400:]}"
            )

        with open(out_path, "rb") as f:
            return f.read(), "audio.mp3"


def _group_whisper_segments(
    segments: list[dict],
    target_sec: float = _MAX_SEG_SECONDS,
    min_sec: float = _MIN_SEG_SECONDS,
) -> list[dict]:
    """Merge tiny Whisper chunks into phrase-like segments.

    Coalesce until we hit sentence punctuation OR the chunk reaches target_sec.
    target_sec lets the caller bias toward shorter chunks (e.g. Studio uses ~6s).
    """
    grouped: list[dict] = []
    buf_text = ""
    buf_start: float | None = None
    buf_end: float = 0.0

    def flush() -> None:
        nonlocal buf_text, buf_start, buf_end
        text = buf_text.strip()
        if text and buf_start is not None:
            grouped.append({"start": buf_start, "end": buf_end, "text": text})
        buf_text = ""
        buf_start = None
        buf_end = 0.0

    for seg in segments:
        text = (seg.get("text") or "").strip()
        if not text:
            continue
        start = float(seg.get("start") or 0.0)
        end = float(seg.get("end") or start)
        if buf_start is None:
            buf_start = start
        buf_text = (buf_text + " " + text).strip()
        buf_end = end

        duration = buf_end - (buf_start or 0.0)
        ends_sentence = text.rstrip().endswith((".", "!", "?"))
        if (ends_sentence and duration >= min_sec) or duration >= target_sec:
            flush()

    flush()
    return grouped


def _emit(payload: dict) -> bytes:
    return (json.dumps(payload, ensure_ascii=False) + "\n").encode("utf-8")


async def _studio_pipeline(
    raw: bytes,
    filename: str,
    *,
    contact_id: str,
    tenant_id: str,
    api_key: str,
    model: str,
    target_seg_seconds: float,
    max_reply_tokens: int,
    start_seconds: float = 0.0,
    end_seconds: float | None = None,
):
    """Shared async generator: ffmpeg → whisper → segment → tutor (NDJSON bytes).

    If start_seconds > 0 or end_seconds is set, only that range is processed.
    Returned segment timestamps are offset back to the ORIGINAL video timeline.
    """
    client = AsyncOpenAI(api_key=api_key)
    offset = max(0.0, float(start_seconds or 0.0))

    yield _emit({"stage": "extracting_audio", "trim_start": offset, "trim_end": end_seconds})
    try:
        audio_bytes, audio_name = await _extract_audio(
            raw, filename, start_seconds=offset, end_seconds=end_seconds,
        )
    except Exception:
        yield _emit({"stage": "error", "message": INTERNAL_ERROR_MESSAGE})
        return

    yield _emit({
        "stage": "audio_ready",
        "bytes": len(audio_bytes),
        "compressed": len(audio_bytes) < len(raw),
    })

    if len(audio_bytes) > _WHISPER_MAX_BYTES:
        yield _emit({"stage": "error", "message": "Áudio extraído ainda excede 25MB. Use um vídeo mais curto."})
        return

    buf = io.BytesIO(audio_bytes)
    buf.name = audio_name

    yield _emit({"stage": "transcribing"})
    try:
        whisper = await client.audio.transcriptions.create(
            model="whisper-1", file=buf, response_format="verbose_json",
        )
    except Exception:
        yield _emit({"stage": "error", "message": INTERNAL_ERROR_MESSAGE})
        return

    raw_segments = [
        {"start": s.start, "end": s.end, "text": s.text}
        for s in (getattr(whisper, "segments", None) or [])
    ]
    duration = float(getattr(whisper, "duration", 0.0) or 0.0)
    language = getattr(whisper, "language", None)
    full_transcript = whisper.text or ""

    yield _emit({
        "stage": "transcribed",
        "full_transcript": full_transcript,
        "language": language,
        "duration": duration,
        "raw_segment_count": len(raw_segments),
    })

    yield _emit({"stage": "segmenting"})
    phrases = _group_whisper_segments(raw_segments, target_sec=target_seg_seconds)
    if not phrases and full_transcript.strip():
        phrases = [{"start": 0.0, "end": duration, "text": full_transcript.strip()}]
    yield _emit({"stage": "segments", "count": len(phrases)})

    history: list[dict] = []
    results: list[dict] = []
    total = len(phrases)

    for idx, ph in enumerate(phrases):
        yield _emit({"stage": "tutor_start", "index": idx, "total": total, "text": ph["text"]})
        try:
            tutor_res = await run_tutor(
                message=ph["text"],
                contact_id=contact_id,
                tenant_id=tenant_id,
                conversation_id=None,
                api_key=api_key,
                history=history,
                model=model,
                max_tokens=max_reply_tokens,
                studio_mode=True,
            )
            reply = tutor_res.reply
            tool_calls = [
                {"tool_name": tc.tool_name, "status": tc.status}
                for tc in tutor_res.tool_calls
            ]
        except Exception:
            reply = INTERNAL_ERROR_MESSAGE
            tool_calls = []

        history.append({"role": "user", "content": ph["text"]})
        history.append({"role": "assistant", "content": reply})

        segment = {
            "index": idx,
            "start": ph["start"] + offset,
            "end": ph["end"] + offset,
            "text": ph["text"],
            "bot_reply": reply,
            "tool_calls": tool_calls,
        }
        results.append(segment)
        yield _emit({"stage": "tutor_done", "index": idx, "total": total, "segment": segment})

    yield _emit({
        "stage": "done",
        "result": {
            "duration": duration + offset,
            "language": language,
            "full_transcript": full_transcript,
            "segments": results,
        },
    })


@router.post("/studio/analyze-video")
async def analyze_video(
    file: UploadFile = File(...),
    contact_id: str = Form(...),
    tenant_id: str = Form(...),
    model: str = Form("gpt-4o-mini"),
    target_seg_seconds: float = Form(_STUDIO_DEFAULT_TARGET_SEC),
    max_reply_tokens: int = Form(_STUDIO_DEFAULT_MAX_TOKENS),
    start_seconds: float = Form(0.0),
    end_seconds: float = Form(-1.0),
):
    """Stream progress (NDJSON) while transcribing + running tutor per segment."""
    settings = get_settings()
    if not settings.OPENAI_API_KEY:
        raise HTTPException(status_code=503, detail="OpenAI API key not configured")

    raw = await file.read()
    if not raw:
        raise HTTPException(status_code=422, detail="Empty file")
    filename = file.filename or "upload.mp4"

    async def stream():
        yield _emit({"stage": "uploaded", "bytes": len(raw), "filename": filename})
        async for chunk in _studio_pipeline(
            raw, filename,
            contact_id=contact_id, tenant_id=tenant_id,
            api_key=settings.OPENAI_API_KEY, model=model,
            target_seg_seconds=target_seg_seconds, max_reply_tokens=max_reply_tokens,
            start_seconds=start_seconds,
            end_seconds=end_seconds if end_seconds > 0 else None,
        ):
            yield chunk

    return StreamingResponse(
        stream(),
        media_type="application/x-ndjson",
        headers={"X-Accel-Buffering": "no", "Cache-Control": "no-cache"},
    )


class YoutubeAnalyzeRequest(BaseModel):
    url: str
    contact_id: str
    tenant_id: str
    model: str = "gpt-4o-mini"
    target_seg_seconds: float = _STUDIO_DEFAULT_TARGET_SEC
    max_reply_tokens: int = _STUDIO_DEFAULT_MAX_TOKENS
    start_seconds: float = 0.0
    end_seconds: float = -1.0


@router.post("/studio/analyze-youtube")
async def analyze_youtube(req: YoutubeAnalyzeRequest):
    """Same pipeline as analyze-video, but starts from a YouTube URL."""
    settings = get_settings()
    if not settings.OPENAI_API_KEY:
        raise HTTPException(status_code=503, detail="OpenAI API key not configured")
    if not _YT_URL_RE.search(req.url):
        raise HTTPException(status_code=422, detail="URL inválida do YouTube")

    async def stream():
        yield _emit({"stage": "downloading", "message": "Baixando do YouTube..."})
        try:
            video_id, video_path, title = await _download_youtube(req.url)
        except Exception:
            yield _emit({"stage": "error", "message": INTERNAL_ERROR_MESSAGE})
            return

        raw = video_path.read_bytes()
        yield _emit({
            "stage": "video_ready",
            "video_url": f"/tutor/studio/video/{video_id}.mp4",
            "title": title,
            "bytes": len(raw),
        })

        async for chunk in _studio_pipeline(
            raw, video_path.name,
            contact_id=req.contact_id, tenant_id=req.tenant_id,
            api_key=settings.OPENAI_API_KEY, model=req.model,
            target_seg_seconds=req.target_seg_seconds,
            max_reply_tokens=req.max_reply_tokens,
            start_seconds=req.start_seconds,
            end_seconds=req.end_seconds if req.end_seconds > 0 else None,
        ):
            yield chunk

    return StreamingResponse(
        stream(),
        media_type="application/x-ndjson",
        headers={"X-Accel-Buffering": "no", "Cache-Control": "no-cache"},
    )


@router.get("/studio/video/{video_id}.mp4")
async def studio_video(video_id: str):
    """Serve a cached YouTube-sourced MP4 for the studio preview."""
    if not re.fullmatch(r"[a-f0-9]{32}", video_id):
        raise HTTPException(status_code=400, detail="Invalid id")
    path = _STUDIO_CACHE_DIR / f"{video_id}.mp4"
    if not path.exists():
        raise HTTPException(status_code=404, detail="Not found")
    return FileResponse(path, media_type="video/mp4")
