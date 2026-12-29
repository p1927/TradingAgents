"""NSE symbols such as M&M.NS (a Nifty 50 constituent) are valid tickers."""

import pytest

from cli.prompts import is_valid_ticker_input
from tradingagents.dataflows.symbols import safe_ticker_component


@pytest.mark.unit
@pytest.mark.parametrize("ticker", ["M&M.NS", "J&KBANK.NS"])
def test_ampersand_symbols_are_accepted(ticker):
    assert safe_ticker_component(ticker) == ticker
    assert is_valid_ticker_input(ticker)


@pytest.mark.unit
def test_path_separators_are_still_rejected():
    with pytest.raises(ValueError):
        safe_ticker_component("M&M/../x")
