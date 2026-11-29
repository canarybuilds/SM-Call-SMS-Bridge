"""
Steelmoth Voice Bridge — CPU-Only LiveKit Voice Agent Worker (0 MB VRAM).

Joins LiveKit SIP call rooms (`call-*` outbound, `inbound-*` inbound), connects:
  - VAD: Silero VAD (CPU)
  - STT: Local Faster-Whisper OpenAI-compatible server (`STT_URL`)
  - LLM: Swappable OpenAI-compatible endpoint (`LLM_BASE_URL`, `LLM_API_KEY`, `LLM_MODEL`)
  - TTS: Pluggable `TTS_PROVIDER=kokoro | fish | openai` (`TTS_URL` / `FISH_API_URL`)

Streams live `agent` and `callee` transcript turns and call lifecycle transitions back to
`bridge-api` (`/internal/events` and `/internal/inbound`), which signs and forwards them
to Steelmoth over HMAC-SHA256 webhooks.
"""

from __future__ import annotations

import asyncio
import json
import logging
import os
import re
import time
from typing import Any

import httpx
from livekit.agents import AutoSubscribe, JobContext, WorkerOptions, cli
from livekit.agents.voice import Agent, AgentSession
from livekit.plugins import openai as lk_openai
from livekit.plugins import silero

try:
    from livekit.plugins import fishaudio as lk_fishaudio
except Exception:  # pragma: no cover - optional outside Docker image
    lk_fishaudio = None

logging.basicConfig(level=logging.INFO, format="[voice-worker] %(levelname)s %(message)s")
log = logging.getLogger("steelmoth-voice-worker")

BRIDGE_PORT = int(os.environ.get("BRIDGE_PORT", "8090"))
BRIDGE_INTERNAL_URL = os.environ.get("BRIDGE_INTERNAL_URL", f"http://127.0.0.1:{BRIDGE_PORT}")
BRIDGE_INTERNAL_SECRET = (
    os.environ.get("BRIDGE_INTERNAL_SECRET") or os.environ.get("BRIDGE_SHARED_SECRET") or ""
).strip()

STT_PROVIDER = os.environ.get("STT_PROVIDER", "whisper").strip().lower()
STT_URL = os.environ.get("STT_URL", "http://127.0.0.1:8000/v1/audio/transcriptions").strip()
STT_MODEL = os.environ.get("STT_MODEL", "Systran/faster-whisper-base").strip()
STT_API_KEY = os.environ.get("STT_API_KEY", "not-needed").strip()

TTS_PROVIDER = os.environ.get("TTS_PROVIDER", "kokoro").strip().lower()
TTS_URL = os.environ.get("TTS_URL", "http://127.0.0.1:8880/v1/audio/speech").strip()
TTS_MODEL = os.environ.get("TTS_MODEL", "kokoro").strip()
TTS_VOICE = os.environ.get("TTS_VOICE", "af_heart").strip()
TTS_API_KEY = os.environ.get("TTS_API_KEY", "not-needed").strip()
FISH_API_URL = os.environ.get("FISH_API_URL", "https://api.fish.audio").strip()
FISH_API_KEY = os.environ.get("FISH_API_KEY", "").strip()
FISH_MODEL = os.environ.get("FISH_MODEL", "s2.1-pro").strip()
FISH_REFERENCE_ID = os.environ.get("FISH_REFERENCE_ID", "").strip()

LLM_BASE_URL = os.environ.get("LLM_BASE_URL", "https://api.openai.com/v1").strip()
LLM_API_KEY = os.environ.get("LLM_API_KEY", "").strip()
LLM_MODEL = os.environ.get("LLM_MODEL", "gpt-4o-mini").strip()
RUNTIME_CONFIG_PATH = os.environ.get("BRIDGE_RUNTIME_CONFIG_PATH", "/data/runtime-config.json").strip()

_GOODBYE_RE = re.compile(r"\b(goodbye|good bye|bye now|bye!|take care|have a (great|good|wonderful|lovely) (day|evening|night))\b", re.I)
_MD_CLEAN_RE = re.compile(r"(\*\*|\*|__|`|~~)")


def load_runtime_config() -> dict[str, Any]:
    """Load UI-configured SIP & Voice AI overrides written by bridge-api (live, no restart needed)."""
    if not RUNTIME_CONFIG_PATH:
        return {}
    try:
        with open(RUNTIME_CONFIG_PATH, "r", encoding="utf-8") as fh:
            data = json.load(fh)
        return data if isinstance(data, dict) else {}
    except FileNotFoundError:
        return {}
    except Exception as exc:
        log.warning("Could not read runtime config %s: %s", RUNTIME_CONFIG_PATH, exc)
        return {}


def _base_v1(url: str) -> str:
    """Convert an OpenAI-compatible endpoint URL (.../v1/audio/...) into its .../v1 base URL."""
    clean = url.rstrip("/")
    for suffix in ("/audio/transcriptions", "/audio/speech", "/chat/completions"):
        if clean.endswith(suffix):
            return clean[: -len(suffix)]
    return clean


def _fish_base_url(url: str) -> str:
    """Normalize Fish Audio base URL to origin root (e.g. https://api.fish.audio)."""
    clean = (url or "https://api.fish.audio").strip().rstrip("/")
    for suffix in ("/v1/tts", "/v1/asr", "/v1"):
        if clean.endswith(suffix):
            return clean[: -len(suffix)]
    return clean or "https://api.fish.audio"


def _format_spoken_phone(raw_from: str, default_cc: str = "+1") -> str:
    """Format an E.164 callback number cleanly for spoken phone delivery (e.g. +61890001234 -> 08 9000 1234)."""
    num = (raw_from or "").strip()
    if not num:
        return ""
    cc = (default_cc or "+1").strip()
    if not cc.startswith("+"):
        cc = f"+{cc}"
    if cc == "+61" and num.startswith("+61") and len(num) == 12:
        nat = f"0{num[3:]}"
        if nat.startswith("04"):
            return f"{nat[:4]} {nat[4:7]} {nat[7:]}"
        return f"{nat[:2]} {nat[2:6]} {nat[6:]}"
    return num


def _augment_outbound_instructions(base_instructions: str, callback_from: str, default_cc: str) -> str:
    spoken_cb = _format_spoken_phone(callback_from, default_cc)
    rules = [
        "PHONE CALL CONVERSATION RULES (CRITICAL):",
        "- You are ALWAYS the CALLER making this outgoing phone call on behalf of your user. The person who answers is the business or recipient you called — NEVER reverse roles or act as the business.",
        "- NEVER invent, guess, or make up last names, partner/guest names, addresses, dietary needs, or personal facts that are not written above. If asked for something you were not given (such as a last name, second guest name, or allergies), answer simply and honestly (for example: 'I only have their first name' or 'No allergies noted').",
        "- Speak in natural, concise 1 to 2 sentence phone turns. Output PLAIN SPOKEN WORDS ONLY — never use markdown, asterisks (**), bullet points, or emojis.",
    ]
    if spoken_cb:
        rules.append(
            f"- If the business asks for a callback phone number to hold a reservation or follow up, you MAY give this callback number: {spoken_cb}. Never share passwords, PINs, or payment card numbers."
        )
    return f"{base_instructions.strip()}\n\n" + "\n".join(rules)


def build_stt(runtime: dict[str, Any] | None = None) -> Any:
    """Pluggable STT: local CPU Faster-Whisper (default, 0 MB VRAM) or native Fish Audio streaming ASR."""
    rt = runtime or {}
    provider = str(rt.get("sttProvider") or STT_PROVIDER).strip().lower() or "whisper"
    if provider == "fish":
        fish_key = str(rt.get("fishApiKey") or FISH_API_KEY).strip()
        fish_url = _fish_base_url(str(rt.get("fishApiUrl") or FISH_API_URL))
        if fish_key and lk_fishaudio is not None:
            log.info("Using native Fish Audio streaming STT (transcribe-stream-1)")
            return lk_fishaudio.STT(
                api_key=fish_key,
                model="transcribe-stream-1",
                eager_eot=True,
                interim_results=True,
                base_url=fish_url,
            )
        log.warning("STT_PROVIDER=fish selected without FISH_API_KEY; falling back to local CPU Whisper")
    return lk_openai.STT(
        model=STT_MODEL,
        base_url=_base_v1(STT_URL),
        api_key=STT_API_KEY or "not-needed",
    )


def build_llm(model_override: str | None = None, runtime: dict[str, Any] | None = None) -> lk_openai.LLM:
    rt = runtime or {}
    base_url = str(rt.get("llmBaseUrl") or LLM_BASE_URL).strip() or "https://api.openai.com/v1"
    api_key = str(rt.get("llmApiKey") or LLM_API_KEY).strip() or "not-needed"
    model = str(model_override or rt.get("llmModel") or LLM_MODEL).strip() or "gpt-4o-mini"
    return lk_openai.LLM(
        model=model,
        base_url=_base_v1(base_url),
        api_key=api_key,
    )


def build_tts(runtime: dict[str, Any] | None = None) -> Any:
    """Pluggable TTS: local CPU Kokoro (default), native Fish Audio WebSocket TTS, or OpenAI."""
    rt = runtime or {}
    provider = str(rt.get("ttsProvider") or TTS_PROVIDER).strip().lower() or "kokoro"
    voice = str(rt.get("ttsVoice") or TTS_VOICE).strip() or "af_heart"
    llm_key = str(rt.get("llmApiKey") or LLM_API_KEY).strip()
    if provider == "fish":
        fish_url = _fish_base_url(str(rt.get("fishApiUrl") or FISH_API_URL))
        fish_key = str(rt.get("fishApiKey") or FISH_API_KEY).strip()
        fish_model = str(rt.get("fishModel") or FISH_MODEL).strip() or "s2.1-pro"
        fish_ref = str(rt.get("fishReferenceId") or FISH_REFERENCE_ID).strip()
        if not fish_ref and re.fullmatch(r"[0-9a-fA-F]{32}", voice):
            fish_ref = voice
        if fish_key and lk_fishaudio is not None:
            kwargs: dict[str, Any] = {
                "api_key": fish_key,
                "model": fish_model,
                "base_url": fish_url,
                "latency_mode": "low",
            }
            if fish_ref:
                kwargs["voice_id"] = fish_ref
            log.info("Using native Fish Audio streaming TTS (model=%s, custom_voice=%s)", fish_model, bool(fish_ref))
            return lk_fishaudio.TTS(**kwargs)
        log.warning("TTS_PROVIDER=fish selected without FISH_API_KEY; falling back to local CPU Kokoro")
    if provider == "openai":
        return lk_openai.TTS(
            model=TTS_MODEL if TTS_MODEL != "kokoro" else "gpt-4o-mini-tts",
            voice=voice if voice != "af_heart" else "alloy",
            api_key=TTS_API_KEY if TTS_API_KEY != "not-needed" else (llm_key or "not-needed"),
        )
    # Default: local CPU Kokoro ONNX (0 MB VRAM)
    return lk_openai.TTS(
        model=TTS_MODEL or "kokoro",
        voice=voice or "af_heart",
        base_url=_base_v1(TTS_URL),
        api_key=TTS_API_KEY or "not-needed",
    )


async def post_internal(path: str, payload: dict[str, Any]) -> None:
    headers = {"Content-Type": "application/json"}
    if BRIDGE_INTERNAL_SECRET:
        headers["Authorization"] = f"Bearer {BRIDGE_INTERNAL_SECRET}"
    try:
        async with httpx.AsyncClient(timeout=10.0) as client:
            await client.post(f"{BRIDGE_INTERNAL_URL.rstrip('/')}{path}", json=payload, headers=headers)
    except Exception as exc:
        log.warning("internal callback %s failed: %s", path, exc)


async def entrypoint(ctx: JobContext) -> None:
    await ctx.connect(auto_subscribe=AutoSubscribe.AUDIO_ONLY)
    raw_meta = ctx.room.metadata or "{}"
    try:
        meta = json.loads(raw_meta)
    except Exception:
        meta = {}

    is_inbound = ctx.room.name.startswith("inbound-") or meta.get("direction") == "inbound"
    provider_call_id = str(meta.get("providerCallId") or ctx.room.name)
    instructions = str(
        meta.get("instructions")
        or (
            "You are a concise AI assistant answering an inbound phone call. "
            "Greet the caller politely, ask for their 6 to 8 digit owner PIN if they are the owner, "
            "or take a brief message."
            if is_inbound
            else "You are an AI assistant placing a brief, polite phone call on behalf of your user."
        )
    )
    voice_model = meta.get("voiceModel")

    collected_lines: list[dict[str, Any]] = []
    dtmf_digits: list[str] = []
    caller_from_holder: list[str] = [""]
    answered_evt = asyncio.Event()
    done_evt = asyncio.Event()
    sip_state: dict[str, Any] = {
        "status": "",
        "code": "",
        "desc": "",
        "answered": False,
        "ringing_sent": False,
        "in_progress_sent": False,
    }

    def _inspect_sip_attrs(participant: Any) -> None:
        attrs = getattr(participant, "attributes", {}) or {}
        phone = attrs.get("sip.phoneNumber", "") or getattr(participant, "identity", "") or ""
        if phone and not caller_from_holder[0]:
            caller_from_holder[0] = str(phone)
        call_status = str(attrs.get("sip.callStatus") or "").strip().lower()
        call_code = str(attrs.get("sip.callStatusCode") or "").strip()
        call_desc = str(attrs.get("sip.callStatusDesc") or "").strip()
        if call_code:
            sip_state["code"] = call_code
        if call_desc:
            sip_state["desc"] = call_desc
        if call_status:
            sip_state["status"] = call_status
            if not is_inbound:
                if call_status == "ringing" and not sip_state["ringing_sent"]:
                    sip_state["ringing_sent"] = True
                    asyncio.create_task(
                        post_internal("/internal/events", {"providerCallId": provider_call_id, "status": "ringing"})
                    )
                elif call_status == "active" and not sip_state["answered"]:
                    sip_state["answered"] = True
                    answered_evt.set()
                    if not sip_state["in_progress_sent"]:
                        sip_state["in_progress_sent"] = True
                        asyncio.create_task(
                            post_internal("/internal/events", {"providerCallId": provider_call_id, "status": "in_progress"})
                        )
                elif call_status in ("hangup", "failed"):
                    done_evt.set()

    for p in ctx.room.remote_participants.values():
        _inspect_sip_attrs(p)

    @ctx.room.on("participant_connected")
    def _on_join(participant: Any) -> None:
        _inspect_sip_attrs(participant)

    @ctx.room.on("participant_attributes_changed")
    def _on_attrs(changed_attrs: Any, participant: Any) -> None:
        _inspect_sip_attrs(participant)

    @ctx.room.on("sip_dtmf_received")
    def _on_sip_dtmf(pkt: Any) -> None:
        digit = getattr(pkt, "digit", "") or ""
        if digit:
            dtmf_digits.append(str(digit))

    DTMF_CODES = {
        "0": 0, "1": 1, "2": 2, "3": 3, "4": 4,
        "5": 5, "6": 6, "7": 7, "8": 8, "9": 9,
        "*": 10, "#": 11,
    }

    async def _publish_dtmf_sequence(digits: str) -> None:
        for ch in digits:
            if ch in ("w", "W"):
                await asyncio.sleep(0.5)
                continue
            code = DTMF_CODES.get(ch)
            if code is None:
                continue
            try:
                await ctx.room.local_participant.publish_dtmf(code=code, digit=ch)
                await asyncio.sleep(0.18)
            except Exception as exc:
                log.warning("publish_dtmf(%s) failed: %s", ch, exc)
                break

    @ctx.room.on("data_received")
    def _on_data(pkt: Any) -> None:
        if getattr(pkt, "topic", "") != "steelmoth.dtmf":
            return
        try:
            raw = getattr(pkt, "data", b"")
            payload = json.loads(raw.decode("utf-8") if isinstance(raw, (bytes, bytearray)) else str(raw))
            digits = str(payload.get("digits") or "").strip()
            if digits:
                asyncio.create_task(_publish_dtmf_sequence(digits))
        except Exception as exc:
            log.warning("Failed to handle steelmoth.dtmf payload: %s", exc)

    runtime = load_runtime_config()
    if not is_inbound:
        callback_from = str(meta.get("from") or runtime.get("sipFromNumber") or os.environ.get("SIP_FROM_NUMBER", "")).strip()
        default_cc = str(runtime.get("defaultCountryCode") or os.environ.get("SIP_DEFAULT_COUNTRY_CODE", "+1")).strip()
        instructions = _augment_outbound_instructions(instructions, callback_from, default_cc)

    callee_spoke_evt = asyncio.Event()
    goodbye_task_holder: list[asyncio.Task[Any] | None] = [None]

    session = AgentSession(
        vad=silero.VAD.load(),
        stt=build_stt(runtime),
        llm=build_llm(voice_model, runtime),
        tts=build_tts(runtime),
    )

    @session.on("conversation_item_added")
    def _on_item(ev: Any) -> None:
        item = getattr(ev, "item", None)
        if not item:
            return
        role = "agent" if getattr(item, "role", "") == "assistant" else "callee"
        raw_text = getattr(item, "text_content", "") or ""
        text = _MD_CLEAN_RE.sub("", raw_text).strip()
        if not text:
            return
        if role == "callee":
            callee_spoke_evt.set()
            if goodbye_task_holder[0] and not goodbye_task_holder[0].done():
                goodbye_task_holder[0].cancel()
        line = {"role": role, "text": text, "at": int(time.time() * 1000)}
        collected_lines.append(line)
        if not is_inbound:
            asyncio.create_task(
                post_internal(
                    "/internal/events",
                    {"providerCallId": provider_call_id, "transcript": [line]},
                )
            )
            # Clean auto-hangup after agent says goodbye and callee does not speak again for 4s
            if role == "agent" and len(collected_lines) >= 2 and _GOODBYE_RE.search(text):
                if goodbye_task_holder[0] and not goodbye_task_holder[0].done():
                    goodbye_task_holder[0].cancel()

                async def _auto_hangup_after_goodbye() -> None:
                    await asyncio.sleep(4.5)
                    log.info("Call %s finished cleanly after goodbye", provider_call_id)
                    done_evt.set()

                goodbye_task_holder[0] = asyncio.create_task(_auto_hangup_after_goodbye())

    @ctx.room.on("participant_disconnected")
    def _on_leave(participant: Any) -> None:
        _inspect_sip_attrs(participant)
        # Allow brief grace window in case bridge-api retries with an alternate dial format (-alt)
        if not sip_state["answered"] and not str(getattr(participant, "identity", "")).endswith("-alt"):
            async def _check_after_grace() -> None:
                await asyncio.sleep(2.4)
                if not sip_state["answered"] and not any(
                    str(getattr(p, "identity", "")).startswith("callee-")
                    for p in ctx.room.remote_participants.values()
                ):
                    done_evt.set()
            asyncio.create_task(_check_after_grace())
            return
        done_evt.set()

    @ctx.room.on("disconnected")
    def _on_room_disconnected(*_args: Any) -> None:
        done_evt.set()

    await session.start(
        room=ctx.room,
        agent=Agent(instructions=instructions),
    )

    if is_inbound:
        await session.generate_reply(
            instructions="Greet the caller concisely and ask how you can help (or for their owner PIN)."
        )
    else:
        # Wait for the SIP callee to actually answer (or fail/reject) before speaking.
        # Also detect fast pre-connect SIP rejections (when callee already left before worker joined).
        async def _guard_empty_room() -> None:
            await asyncio.sleep(5.0)
            if not sip_state["answered"] and not ctx.room.remote_participants:
                done_evt.set()

        empty_guard = asyncio.create_task(_guard_empty_room())
        wait_answer = asyncio.create_task(answered_evt.wait())
        wait_done = asyncio.create_task(done_evt.wait())
        try:
            done_set, pending = await asyncio.wait(
                {wait_answer, wait_done},
                timeout=65.0,
                return_when=asyncio.FIRST_COMPLETED,
            )
            for t in pending:
                t.cancel()
        except Exception:
            wait_answer.cancel()
            wait_done.cancel()
        finally:
            empty_guard.cancel()

        if not sip_state["answered"]:
            code = sip_state["code"]
            desc = sip_state["desc"]
            if code in ("486", "600"):
                final_status = "busy"
                err_msg = f"Line busy (SIP {code}{': ' + desc if desc else ''})."
            elif code in ("408", "480", "487") or (not done_evt.is_set()):
                final_status = "no_answer"
                err_msg = f"No answer{f' (SIP {code}: {desc})' if code else ''}."
            else:
                final_status = "failed"
                err_msg = (
                    f"SIP {code}: {desc}"
                    if code
                    else "SIP call was rejected or failed before answer. Check Voice Bridge logs for carrier details."
                )
            log.warning("Outbound call %s ended before answer (%s): %s", provider_call_id, final_status, err_msg)
            await post_internal(
                "/internal/events",
                {"providerCallId": provider_call_id, "status": final_status, "error": err_msg},
            )
            return

        # Pause briefly (~1s) so if the recipient says "Hello?" first, we don't talk over them.
        try:
            await asyncio.wait_for(callee_spoke_evt.wait(), timeout=1.1)
        except asyncio.TimeoutError:
            pass
        if not callee_spoke_evt.is_set() and not done_evt.is_set():
            await session.generate_reply(
                instructions="Start the call now in 1 to 2 short plain spoken sentences with your clear upfront AI disclosure and the reason you are calling."
            )

    max_seconds = max(30, min(1800, int(meta.get("maxMinutes") or 5) * 60))
    try:
        await asyncio.wait_for(done_evt.wait(), timeout=max_seconds)
    except asyncio.TimeoutError:
        log.info("Call %s reached max duration (%ss)", provider_call_id, max_seconds)

    if is_inbound:
        caller_msgs = " ".join(l["text"] for l in collected_lines if l["role"] == "callee").strip()
        for p in ctx.room.remote_participants.values():
            _inspect_sip_attrs(p)
        caller_from = caller_from_holder[0]
        pin_str = "".join(d for d in dtmf_digits if d.isdigit())
        await post_internal(
            "/internal/inbound",
            {
                "providerCallId": provider_call_id,
                "from": caller_from,
                "to": str(runtime.get("sipFromNumber") or os.environ.get("SIP_FROM_NUMBER", "")),
                **({"dtmfPin": pin_str} if pin_str else {}),
                **({"message": caller_msgs} if caller_msgs else {}),
            },
        )
    else:
        await post_internal("/internal/events", {"providerCallId": provider_call_id, "status": "completed"})


if __name__ == "__main__":
    # Bind internal worker HTTP probe to localhost on an ephemeral port (0) by default
    # so host-network mode never collides with port 8081 on the user's machine.
    worker_port = int(os.environ.get("WORKER_HTTP_PORT", "0"))
    cli.run_app(WorkerOptions(entrypoint_fnc=entrypoint, host="127.0.0.1", port=worker_port))
