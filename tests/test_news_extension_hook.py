"""A host's extra news tools are bound by the analyst and run by its tool node: one list."""

import pytest
from langchain_core.tools import tool

from tradingagents.agents.analysts import news_analyst
from tradingagents.graph.analyst_execution import build_analyst_execution_plan


@tool
def host_research(ticker: str) -> str:
    """Host research."""
    return ticker


@pytest.mark.unit
def test_extension_tools_reach_the_tool_node(monkeypatch):
    monkeypatch.setattr(news_analyst, "NEWS_EXTENSION", lambda state: ([host_research], "guidance "))
    [spec] = build_analyst_execution_plan(["news"]).specs
    assert spec.tools == news_analyst.tools_for({})[0] == (*news_analyst.TOOLS, host_research)


@pytest.mark.unit
def test_without_a_host_the_analyst_keeps_its_own_tools(monkeypatch):
    monkeypatch.setattr(news_analyst, "NEWS_EXTENSION", None)
    assert build_analyst_execution_plan(["news"]).specs[0].tools == news_analyst.TOOLS
