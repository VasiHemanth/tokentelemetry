import asyncio
import json
from threading import Event

import power_meter
from test_remote_auth import _request


def test_api_can_respond_while_power_calibration_samples(monkeypatch):
    async def check():
        loop = asyncio.get_running_loop()
        sampling_started = asyncio.Event()
        release_sampler = Event()

        def sample(*, duration_s, interval_s):
            loop.call_soon_threadsafe(sampling_started.set)
            assert release_sampler.wait(timeout=5), "API did not respond during sampling"
            return {"watts": 42.0, "source": "fixture", "samples": 4}

        monkeypatch.setattr(power_meter, "sample_average_watts", sample)
        client = ("127.0.0.1", 12345)
        calibration = asyncio.create_task(
            _request("POST", "/config/power/calibrate", client=client)
        )
        try:
            await asyncio.wait_for(sampling_started.wait(), timeout=5)
            status, _, _ = await _request("GET", "/", client=client)
            assert status == 200
        finally:
            release_sampler.set()
            status, _, body = await calibration

        assert status == 200
        assert json.loads(body) == {"measured": 42.0, "source": "fixture", "samples": 4}

    asyncio.run(check())
