import unittest

import httpx

from server import Paseo


CHAT = "00000000-0000-4000-8000-000000000001"
OPERATION = "00000000-0000-4000-8000-000000000002"


class PaseoChecks(unittest.IsolatedAsyncioTestCase):
    async def test_baseline_and_read_across_empty_filtered_pages(self):
        def handle(request):
            if request.url.path.endswith("/messages"):
                cursor = request.url.params.get("cursor")
                if not cursor:
                    return httpx.Response(200, json={"messages": [], "nextCursor": "page2"})
                sequences = [2, 3] if cursor == "page2" else [1]
                return httpx.Response(200, json={
                    "messages": [{"role": "assistant", "sequence": seq, "text": str(seq)} for seq in sequences],
                    "nextCursor": "page3" if cursor == "page2" else None})
            return httpx.Response(200, json={"chat": {"status": "idle"}})

        async with httpx.AsyncClient(base_url="https://example.test", transport=httpx.MockTransport(handle)) as client:
            api = Paseo(client, {CHAT})
            baseline = await api.watch(CHAT, None, 0)
            self.assertEqual((baseline["messages"], baseline["next_sequence"]), ([], 3))
            self.assertEqual([m["sequence"] for m in (await api.watch(CHAT, 1, 0))["messages"]], [2, 3])
            self.assertEqual((await api.watch(CHAT, 3, 0))["messages"], [])

    async def test_running_wait_wakes_and_send_preserves_operation(self):
        ready = False
        writes = []

        def handle(request):
            nonlocal ready
            if request.method == "POST":
                writes.append((request.headers["Idempotency-Key"], request.content))
                return httpx.Response(202, json={"status": "accepted"})
            if request.url.path.endswith("/wait"):
                ready = True
                return httpx.Response(200, json={"status": "idle"})
            if request.url.path.endswith("/messages"):
                return httpx.Response(200, json={"messages": [
                    {"role": "assistant", "sequence": 9, "text": "ready" if ready else "rea"}]})
            return httpx.Response(200, json={"chat": {"status": "idle" if ready else "running",
                                                      "provider": "antigravity", "model": "gemini-pro-orchestrator-neon"}})

        async with httpx.AsyncClient(base_url="https://example.test", transport=httpx.MockTransport(handle)) as client:
            api = Paseo(client, {CHAT})
            result = await api.watch(CHAT, 8, 3)
            self.assertEqual((result["messages"][0]["text"], result["next_sequence"]), ("ready", 9))
            for attempt in range(2):
                await api.send(CHAT, "one command", OPERATION)
            self.assertEqual(writes[0], writes[1])
            with self.assertRaises(ValueError):
                await api.send(OPERATION, "wrong chat", OPERATION)
            self.assertEqual(len(writes), 2)

    async def test_wrong_neon_model_is_read_only(self):
        def handle(request):
            self.assertEqual(request.method, "GET")
            return httpx.Response(200, json={"chat": {"status": "idle", "provider": "antigravity", "model": "gemini-4-neon"}})
        async with httpx.AsyncClient(base_url="https://example.test", transport=httpx.MockTransport(handle)) as client:
            with self.assertRaisesRegex(ValueError, "gemini-pro-orchestrator-neon"):
                await Paseo(client, {CHAT}).send(CHAT, "command", OPERATION)

    async def test_batch_cursor_only_acknowledges_returned_records(self):
        rows = [{"role": "user", "sequence": seq, "text": "hello"} for seq in range(1, 26)]
        def handle(request):
            return httpx.Response(200, json={"chat": {"status": "idle"}, "messages": rows})
        async with httpx.AsyncClient(base_url="https://example.test", transport=httpx.MockTransport(handle)) as client:
            api = Paseo(client, {CHAT})
            first = await api.watch(CHAT, 0, 0)
            self.assertTrue(first["more"])
            second = await api.watch(CHAT, first["next_sequence"], 0)
            self.assertEqual([row["sequence"] for row in second["messages"]], list(range(21, 26)))
