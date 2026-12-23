"""Muse. PROVISIONAL: no published inbound webhook format was found, so this is a generic
message envelope. Check it against the real product before relying on it."""
import json

from .base import Adapter, aliased, wake_text


class MuseAdapter(Adapter):
    name = "muse"

    def build_wake(self, payload):
        return json.dumps({"message": wake_text(payload), "context": payload}).encode()

    def normalise_reply(self, data):
        return super().normalise_reply(aliased(
            data, {"task_id": "job_id", "response": "body"},
            {"done": "completed", "error": "failed", "needs_approval": "waiting_approval"}))
