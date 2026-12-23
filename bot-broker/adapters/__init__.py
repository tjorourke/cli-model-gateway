"""Adapter registry: maps a route's adapter name to payload/reply translation."""
from .base import Adapter, AdapterError
from .grok_bot import GrokBotAdapter
from .muse import MuseAdapter
from .openai_dots import OpenAIDotsAdapter

DEFAULT_ADAPTER = "grok_bot"
_REGISTRY = {}


def register(adapter):
    _REGISTRY[adapter.name] = adapter


def get(name):
    try:
        return _REGISTRY[name or DEFAULT_ADAPTER]
    except KeyError:
        raise AdapterError(f"unknown adapter '{name}'")


def names():
    return sorted(_REGISTRY)


for _adapter in (GrokBotAdapter(), OpenAIDotsAdapter(), MuseAdapter()):
    register(_adapter)
