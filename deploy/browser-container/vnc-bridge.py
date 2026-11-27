"""Relay noVNC binary messages between two private Unix sockets."""
import asyncio
import os

from websockets.exceptions import ConnectionClosed
from websockets.server import WebSocketServerProtocol, unix_serve

RUNTIME = "/tmp/outpost-browser"


async def relay(viewer: WebSocketServerProtocol) -> None:
    """Stream with backpressure and close both sides when either disconnects."""
    if viewer.path != "/websockify":
        await viewer.close(1002)
        return
    try:
        reader, writer = await asyncio.open_unix_connection(f"{RUNTIME}/vnc.sock")
    except OSError:
        await viewer.close(1011)
        return

    async def to_vnc() -> None:
        async for data in viewer:
            if not isinstance(data, bytes):
                await viewer.close(1003)
                return
            writer.write(data)
            await writer.drain()

    async def to_viewer() -> None:
        while data := await reader.read(64 * 1024):
            await viewer.send(data)

    tasks = [asyncio.create_task(copy()) for copy in (to_vnc, to_viewer)]
    try:
        await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
    finally:
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        writer.close()
        try:
            await writer.wait_closed()
            await viewer.close()
        except (ConnectionClosed, OSError):
            pass


async def main() -> None:
    """Listen only on the private socket reached by the authenticated proxy."""
    os.umask(0o077)
    async with unix_serve(
        relay, f"{RUNTIME}/websocket.sock", subprotocols=["binary"], compression=None,
        max_size=1024 * 1024, max_queue=8, close_timeout=2,
    ):
        await asyncio.Future()


if __name__ == "__main__":
    asyncio.run(main())
