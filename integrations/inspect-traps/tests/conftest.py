"""Keeps the tests offline: Inspect estimates token counts with tiktoken, which downloads its encoding on first use.
The mock model's counts don't matter here, so they are estimated from length instead."""

import pytest
from inspect_ai.model._providers.mockllm import MockLLM


@pytest.fixture(autouse=True)
def offline_token_counts(monkeypatch):
    async def by_length(self, text: str) -> int:
        return max(1, len(text) // 4)

    monkeypatch.setattr(MockLLM, "count_text_tokens", by_length)
