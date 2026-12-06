#!/usr/bin/env python3
"""Phase 17 — one browser-use 1.0.9 job, one ephemeral Chromium profile.

Reads job config from env, prints one JSON line prefixed with
BROWSER_USE_RESULT:. Bun worker parses that line; stdout/stderr otherwise
ignored. This process is expected to be killed (SIGKILL process group) on
timeout or stop.
"""
import asyncio
import json
import os
import sys
from typing import List, Optional

# Hard-fail sanitization. browser-use 1.0 removed several BROWSER_USE_*
# env vars and raises at Browser() init if any of them are present. Our
# `.env` still uses those names for the Bun-side config, and even though
# buildChildEnv in browserUseRunner.ts no longer forwards them, the
# python-dotenv autoload inside browser-use can inject them from a nearby
# `.env` file. Delete anything we do not explicitly need before the
# library is imported.
_KEEP_BU_ENV = {
    "BROWSER_USE_API_KEY",
    "BROWSER_USE_OPENAI_API_KEY",
    "BROWSER_USE_OPENAI_BASE_URL",
}
for _k in list(os.environ.keys()):
    if _k.startswith("BROWSER_USE_") and _k not in _KEEP_BU_ENV:
        os.environ.pop(_k, None)

from pydantic import BaseModel


class ReportResult(BaseModel):
    report_url: str
    passages: List[str]


def build_llm():
    # Prefer the documented top-level re-exports; fall back to the
    # submodule in case a future patch release reshuffles them.
    try:
        from browser_use import ChatBrowserUse, ChatOpenAI  # type: ignore
    except ImportError:
        from browser_use.llm import (  # type: ignore
            ChatBrowserUse,
            ChatOpenAI,
        )

    model = os.environ["RENSCHAT_BU_MODEL"]
    if model.startswith("bu-"):
        # browser-use 1.0.9 accepts bu-fast/bu-4.0/... via ChatBrowserUse.
        # BROWSER_USE_API_KEY is read from env by the wrapper.
        return ChatBrowserUse(model=model)

    if model.startswith("openai:"):
        # Only pass api_key/base_url when set. Passing api_key=None
        # explicitly would override ChatOpenAI's OPENAI_API_KEY fallback.
        kwargs = {}
        key = os.environ.get("BROWSER_USE_OPENAI_API_KEY") or os.environ.get(
            "OPENAI_API_KEY"
        )
        if key:
            kwargs["api_key"] = key
        base = os.environ.get("BROWSER_USE_OPENAI_BASE_URL")
        if base:
            kwargs["base_url"] = base
        return ChatOpenAI(model=model.split(":", 1)[1], **kwargs)

    # anthropic:/google:/groq: are passed through as a Pydantic AI string.
    return model


def emit(payload: dict) -> None:
    sys.stdout.write("BROWSER_USE_RESULT:" + json.dumps(payload) + "\n")
    sys.stdout.flush()


def usage_total(result) -> Optional[int]:
    usage = getattr(result, "usage", None)
    if usage is None:
        return None
    for attr in ("total_tokens", "totalTokens"):
        value = getattr(usage, attr, None)
        if isinstance(value, int):
            return value
    if isinstance(usage, dict):
        for key in ("total_tokens", "totalTokens"):
            value = usage.get(key)
            if isinstance(value, int):
                return value
    return None


def _make_browser(Browser, allowed, headless, profile_dir, block_ips):
    # `block_ip_addresses` is documented but has moved around across
    # patch releases. Try with it; if TypeError, retry without so we
    # still start (a hard failure here previously produced a silent
    # BROWSER_USE_CHILD_FAILED because setup ran outside try/except).
    base = {
        "headless": headless,
        "allowed_domains": allowed,
        "user_data_dir": profile_dir,
    }
    if block_ips:
        try:
            return Browser("chromium", block_ip_addresses=True, **base)
        except TypeError:
            pass
    return Browser("chromium", **base)


async def _stop_browser(browser) -> None:
    for method in ("stop", "close", "kill"):
        fn = getattr(browser, method, None)
        if fn is None:
            continue
        try:
            r = fn()
            if asyncio.iscoroutine(r):
                await r
            return
        except Exception:
            continue


def log(msg: str) -> None:
    # Progress lines go to stderr; the runner streams them to onProgress.
    # Make it explicit so operators can tell "import stuck" apart from
    # "Chromium launching" apart from "agent.run hanging".
    sys.stderr.write(f"[runner] {msg}\n")
    sys.stderr.flush()


async def main() -> int:
    log(
        "start "
        f"model={os.environ.get('RENSCHAT_BU_MODEL', '?')} "
        f"index={os.environ.get('RENSCHAT_BU_INDEX_URL', '?')} "
        f"python={sys.executable}"
    )

    # Import errors happen before any emit() otherwise — that is exactly
    # how a healthy-looking child (exit 1, no stdout marker) surfaced as
    # BROWSER_USE_CHILD_FAILED.
    log("importing browser_use")
    try:
        from browser_use import Agent, Browser
    except Exception as exc:  # noqa: BLE001
        log(f"import failed: {exc!r}")
        emit(
            {
                "status": "error",
                "passages": [],
                "errorCode": "BROWSER_USE_IMPORT_FAILED",
                "errorMessage": repr(exc)[:400],
            }
        )
        return 1
    log("browser_use imported")

    # Runtime config uses the RENSCHAT_BU_* prefix (see
    # src/services/research/browserUseRunner.ts::buildChildEnv). We
    # deliberately do NOT read BROWSER_USE_* here: browser-use 1.0 removed
    # several of those env vars and throws if any are present.
    allowed = [
        d.strip()
        for d in os.environ.get("RENSCHAT_BU_ALLOWED_DOMAINS", "").split(",")
        if d.strip()
    ]
    max_steps = int(os.environ.get("RENSCHAT_BU_MAX_STEPS", "25"))
    timeout_s = int(os.environ.get("RENSCHAT_BU_TIMEOUT_SECONDS", "120"))
    token_budget = int(os.environ.get("RENSCHAT_BU_TOKEN_BUDGET", "50000"))
    headless = os.environ.get("RENSCHAT_BU_HEADLESS", "1") == "1"
    block_ips = os.environ.get("RENSCHAT_BU_BLOCK_IP_ADDRESSES", "1") == "1"
    profile_dir = os.environ["RENSCHAT_BU_PROFILE_DIR"]
    index_url = os.environ["RENSCHAT_BU_INDEX_URL"]
    task = os.environ["RENSCHAT_BU_TASK"]

    browser = None
    try:
        log(
            "launching browser "
            f"headless={headless} block_ips={block_ips} "
            f"allowed={allowed or '[]'}"
        )
        browser = _make_browser(Browser, allowed, headless, profile_dir, block_ips)
        log("browser launched")
        agent = Agent(
            task,
            llm=build_llm(),
            browser=browser,
            output_model_schema=ReportResult,
        )
        log(f"agent.run start max_steps={max_steps} timeout={timeout_s}s")
        result = await agent.run(max_steps=max_steps, timeout=timeout_s)
        log(f"agent.run done status={getattr(result, 'status', '?')}")

        status = getattr(result, "status", "error")
        if status != "completed":
            emit(
                {
                    "status": "timeout" if status == "timeout" else "error",
                    "passages": [],
                    "errorCode": f"BROWSER_USE_{status.upper()}",
                    "errorMessage": str(getattr(result, "error", ""))[:400],
                }
            )
            return 1

        structured = getattr(result, "structured_output", None)
        if structured is None:
            emit(
                {
                    "status": "error",
                    "passages": [],
                    "errorCode": "BROWSER_USE_NO_STRUCTURED_OUTPUT",
                }
            )
            return 1
        data = (
            structured.model_dump()
            if hasattr(structured, "model_dump")
            else dict(structured)
        )
        final_url = str(data.get("report_url", "")).strip()
        passages = [
            str(p).strip() for p in data.get("passages", []) if str(p).strip()
        ]
        if not final_url or not passages:
            emit(
                {
                    "status": "error",
                    "passages": [],
                    "errorCode": "BROWSER_USE_EMPTY_RESULT",
                }
            )
            return 1
        tokens = usage_total(result)
        emit(
            {
                "status": "ok",
                "finalUrl": final_url,
                "passages": passages[:3],
                **({"usageTotalTokens": tokens} if tokens is not None else {}),
            }
        )
        if tokens is not None and tokens > token_budget:
            return 2
        return 0
    except asyncio.CancelledError:
        emit({"status": "cancelled", "passages": [], "errorCode": "CANCELLED"})
        return 1
    except Exception as exc:  # noqa: BLE001
        emit(
            {
                "status": "error",
                "passages": [],
                "errorCode": "BROWSER_USE_EXCEPTION",
                "errorMessage": repr(exc)[:400],
            }
        )
        return 1
    finally:
        if browser is not None:
            await _stop_browser(browser)


if __name__ == "__main__":
    raise SystemExit(asyncio.run(main()))