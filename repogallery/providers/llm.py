"""OpenAI-compatible chat (DeepSeek / Gemini / OpenAI / local servers).

Streaming yields `{"type": "delta", "text"}` events and, at the end of a round,
one `{"type": "tool_calls", "calls": [...]}` event. Provider quirks handled here:
- Gemini returns tool calls with finish_reason "stop": tool calls are detected by
  presence, never by finish_reason.
- Gemini attaches `extra_content` (thought_signature) to tool calls; it must be
  echoed back on the assistant message, so it is captured per call.
- Some providers send chunks with empty `choices` (usage / final chunks): skipped.
"""

from __future__ import annotations

import json
import logging
import re
from typing import Any, AsyncIterator

from openai import AsyncOpenAI, DefaultAsyncHttpxClient

try:  # openai>=3 is built on httpx2; older releases on httpx
    import httpx2 as _http
except ImportError:  # pragma: no cover
    import httpx as _http

log = logging.getLogger(__name__)


class LLM:
    def __init__(self, cfg: dict, api_key: str):
        self.cfg = cfg
        self.model: str = cfg.get("model") or ""
        self.temperature = cfg.get("temperature")
        self.max_tokens = cfg.get("max_tokens")
        self.extra: dict[str, Any] = dict(cfg.get("extra") or {})
        self.available = bool(api_key and self.model)
        timeout = float(cfg.get("timeout", 30))
        self.client = AsyncOpenAI(
            api_key=api_key or "missing",
            base_url=cfg.get("base_url") or None,
            max_retries=1,
            timeout=timeout,
            # keep TLS connections alive between turns (httpx default is 5 s)
            http_client=DefaultAsyncHttpxClient(
                timeout=_http.Timeout(timeout, connect=10.0),
                limits=_http.Limits(max_connections=20, max_keepalive_connections=8, keepalive_expiry=120.0),
            ),
        )

    def _kwargs(self, **override: Any) -> dict[str, Any]:
        kw: dict[str, Any] = {"model": self.model}
        if self.temperature is not None:
            kw["temperature"] = self.temperature
        if self.max_tokens:
            kw["max_tokens"] = self.max_tokens
        kw.update(self.extra)
        kw.update({k: v for k, v in override.items() if v is not None})
        return kw

    async def stream(self, messages: list[dict], tools: list[dict] | None = None,
                     tool_choice: Any = None) -> AsyncIterator[dict]:
        kw = self._kwargs(messages=messages, stream=True)
        if tools:
            kw["tools"] = tools
            kw["tool_choice"] = tool_choice or "auto"
        stream = await self.client.chat.completions.create(**kw)
        calls: dict[int, dict] = {}
        try:
            async for chunk in stream:
                if not chunk.choices:
                    continue
                delta = chunk.choices[0].delta
                if delta is None:
                    continue
                if delta.content:
                    yield {"type": "delta", "text": delta.content}
                for tc in delta.tool_calls or []:
                    slot = calls.setdefault(tc.index or 0, {"id": "", "name": "", "arguments": "", "extra_content": None})
                    if tc.id and not slot["id"]:
                        slot["id"] = tc.id
                    fn = tc.function
                    if fn is not None:
                        if fn.name and not slot["name"]:
                            slot["name"] = fn.name
                        if fn.arguments:
                            slot["arguments"] += fn.arguments
                    extra = (getattr(tc, "model_extra", None) or {}).get("extra_content")
                    if extra:
                        slot["extra_content"] = extra
        finally:
            await stream.close()
        if calls:
            yield {"type": "tool_calls", "calls": [calls[i] for i in sorted(calls)]}

    async def stream_text(self, messages: list[dict], **override: Any) -> AsyncIterator[str]:
        """Plain streaming of the reply text (no tools)."""
        stream = await self.client.chat.completions.create(**self._kwargs(messages=messages, stream=True, **override))
        try:
            async for chunk in stream:
                if chunk.choices and chunk.choices[0].delta is not None and chunk.choices[0].delta.content:
                    yield chunk.choices[0].delta.content
        finally:
            await stream.close()

    async def complete_json(self, messages: list[dict]) -> dict:
        """Non-streaming call that must return a JSON object."""
        kw = self._kwargs(messages=messages)
        try:
            resp = await self.client.chat.completions.create(**kw, response_format={"type": "json_object"})
        except Exception as exc:  # noqa: BLE001 — some providers reject response_format
            log.info("json mode rejected (%s), retrying without it", type(exc).__name__)
            resp = await self.client.chat.completions.create(**kw)
        return parse_json_loose(resp.choices[0].message.content or "")

    async def ping(self) -> None:
        """Cheap request that keeps the connection warm."""
        await self.client.models.list()


def parse_json_loose(text: str) -> dict:
    text = text.strip()
    fenced = re.search(r"```(?:json)?\s*(\{.*\})\s*```", text, re.S)
    if fenced:
        text = fenced.group(1)
    try:
        return json.loads(text)
    except json.JSONDecodeError:
        start, end = text.find("{"), text.rfind("}")
        if start != -1 and end > start:
            return json.loads(text[start:end + 1])
        raise


def assistant_tool_message(content: str, calls: list[dict]) -> dict:
    """Assistant message carrying tool calls, with Gemini's extra_content echoed back."""
    tool_calls = []
    for call in calls:
        item: dict[str, Any] = {
            "id": call["id"] or f"call_{call['name']}",
            "type": "function",
            "function": {"name": call["name"], "arguments": call["arguments"] or "{}"},
        }
        if call.get("extra_content"):
            item["extra_content"] = call["extra_content"]
        tool_calls.append(item)
    return {"role": "assistant", "content": content or None, "tool_calls": tool_calls}
