"""Local dev stack: relay + fake Grok STT + fake Grok Bot, no xAI account needed.

    python dev/fake_stack.py      # relay on ws://localhost:8099/ws?token=dev
The fake Bot replies through the relay's real MCP endpoint after 1.5 s.
"""
import asyncio, json, os, sys
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import httpx, uvicorn, websockets
from fastapi import FastAPI, Request
from mcp.client.session import ClientSession
from mcp.client.streamable_http import streamable_http_client

RELAY, BOT, STT = 8099, 8098, 8097
REPLY = ("พรุ่งนี้กรุงเทพฯ มีโอกาสฝนตกช่วงบ่ายประมาณ 60% อุณหภูมิ 26 ถึง 33 องศา "
         "ถ้าจะไปวิ่งตอนเย็น แนะนำให้พกเสื้อกันฝนบาง ๆ ไปด้วย และเลือกเส้นทางที่มีที่หลบฝน "
         "เช่น สวนลุมพินี ซึ่งมีศาลาหลายจุด ส่วนวันมะรืนน่าจะแดดออกทั้งวัน เหมาะกับการซ้อม long run ครับ")

async def fake_stt(ws):
    await ws.send(json.dumps({"type": "transcript.created"}))
    n = 0
    async for m in ws:
        if isinstance(m, bytes):
            n += len(m)
            if n >= 3200 and n - len(m) < 3200:
                await ws.send(json.dumps({"type": "transcript.partial", "text": "พรุ่งนี้", "is_final": False}))
            continue
        if json.loads(m).get("type") == "audio.done":
            await ws.send(json.dumps({"type": "transcript.partial", "text": "พรุ่งนี้ฝนจะตกไหม ไปวิ่งได้หรือเปล่า", "is_final": True, "speech_final": True}))
            await ws.send(json.dumps({"type": "transcript.done"}))
            return

bot = FastAPI()

@bot.post("/v1/stt")  # fake Paxa STT Lite: slower, better text
async def fake_paxa():
    await asyncio.sleep(1.2)
    return {"text": "พรุ่งนี้ฝนจะตกไหม ไปวิ่ง long run ได้หรือเปล่า", "usage": {"seconds": 2.0, "credits": 0.28}}
@bot.post("/hook")
async def hook(req: Request):
    body = await req.json()
    async def answer():
        await asyncio.sleep(1.5)
        async with httpx.AsyncClient(headers={"Authorization": "Bearer dev-mcp"}) as hc:
            async with streamable_http_client(f"http://127.0.0.1:{RELAY}/mcp", http_client=hc) as (r, w, *_):
                async with ClientSession(r, w) as s:
                    await s.initialize()
                    await s.call_tool("reply_to_glasses", {"msg_id": body["msg_id"], "text": REPLY})
    asyncio.create_task(answer())
    return {"ok": True}

async def main():
    os.environ.update({"RELAY_APP_TOKEN": "dev", "MCP_TOKEN": "dev-mcp", "XAI_API_KEY": "dev",
        "XAI_STT_URL": f"ws://127.0.0.1:{STT}/v1/stt", "GROKBOT_WEBHOOK_URL": f"http://127.0.0.1:{BOT}/hook",
        "GROKBOT_WEBHOOK_KEY": "dev-hook", "PAXA_API_KEY": "dev", "PAXA_URL": f"http://127.0.0.1:{BOT}/v1/stt",
        "FINAL_STT": "paxa", "RECORD_LAST": "10"})
    from relay.main import create_app
    await websockets.serve(fake_stt, "127.0.0.1", STT)
    cfg = lambda app, port: uvicorn.Server(uvicorn.Config(app, host="0.0.0.0", port=port, log_level="info"))
    await asyncio.gather(cfg(create_app(), RELAY).serve(), cfg(bot, BOT).serve())

asyncio.run(main())
