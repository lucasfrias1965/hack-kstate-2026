import asyncio
import json
import websockets

async def listen():
    uri = "ws://127.0.0.1:9001"
    print(f"Connecting to Grimoire at {uri}...")
    async with websockets.connect(uri) as ws:
        print("Connected! Waiting for etched spells...\n")
        async for raw in ws:
            data = json.loads(raw)
            print("=== RECEIVED SYNC PAYLOAD ===")
            print(json.dumps(data, indent=2))
            print("=============================\n")

if __name__ == "__main__":
    asyncio.run(listen())