"""OpenAI Dots. PROVISIONAL: no published inbound webhook format was found, so this is a generic
event envelope. Check it against the real product before relying on it."""
import json

from .base import Adapter, aliased, wake_text


class OpenAIDotsAdapter(Adapter):
    name = "openai_dots"

    def build_wake(self, payload):
        return json.dumps({"type": "bot_broker." + payload["event"], "id": payload["job_id"],
                           "input": wake_text(payload), "data": payload}).encode()

    def normalise_reply(self, data):
        return super().normalise_reply(aliased(
            data, {"id": "job_id", "output": "body", "output_text": "body"},
            {"succeeded": "completed", "requires_action": "waiting_approval"}))
