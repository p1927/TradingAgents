"""A run's date is judged on the ticker's market clock, not the host's."""

from datetime import datetime, timedelta
from zoneinfo import ZoneInfo

import pytest

from tradingagents.dataflows import date_window
from tradingagents.graph.trading_graph import TradingAgentsGraph

# UTC+14 and UTC-12 are always on different calendar days, so no host clock can satisfy both.
AHEAD, BEHIND = "Pacific/Kiritimati", "Etc/GMT+12"


@pytest.mark.unit
def test_market_today_is_accepted_whatever_the_host_date(monkeypatch):
    zones = {"EAST": AHEAD, "WEST": BEHIND}
    monkeypatch.setattr(date_window, "MARKET_TIMEZONE", zones.get)
    today = datetime.now(ZoneInfo(AHEAD)).date()
    graph = object.__new__(TradingAgentsGraph)

    assert graph._checked_trade_date("EAST", today.isoformat()) == today.isoformat()
    assert graph.config["market_timezone"] == AHEAD
    with pytest.raises(ValueError, match="future"):
        graph._checked_trade_date("EAST", (today + timedelta(days=1)).isoformat())
    with pytest.raises(ValueError, match="future"):
        graph._checked_trade_date("WEST", today.isoformat())
