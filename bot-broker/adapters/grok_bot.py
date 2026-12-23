"""Grok Bot webhook routines. The wire format is the original grok-broker payload, unchanged."""
from .base import Adapter


class GrokBotAdapter(Adapter):
    name = "grok_bot"
