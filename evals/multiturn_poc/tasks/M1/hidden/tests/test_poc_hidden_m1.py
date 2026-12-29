import asyncio
import sys
import pytest

from transitions.extensions.asyncio import AsyncMachine


async def _cancel_soon():
    await asyncio.sleep(1)
    raise TimeoutError("Callback was not cancelled!")


@pytest.mark.skipif(sys.version_info < (3, 11), reason="Cancel requires Python 3.11+")
def test_user_cancel():
    """Verbatim upstream regression test from pytransitions/transitions#712 (test_user_cancel)."""
    machine = AsyncMachine(states=["A", "B"], initial="A", before_state_change=_cancel_soon)

    async def run1():
        try:
            await asyncio.wait_for(machine.to_B(), timeout=0.5)
        except asyncio.TimeoutError:
            return  # expected case
        assert False, "Expected a TimeoutError"

    async def run2():
        async def raise_timeout():
            raise asyncio.TimeoutError("My custom timeout")

        try:
            machine.add_transition("cancelled", "A", "B", before=raise_timeout)
            await machine.cancelled()
        except asyncio.TimeoutError:
            return  # expected case
        assert False, "Expected a TimeoutError"

    asyncio.run(run1())
    assert machine.is_A()
    asyncio.run(run2())
