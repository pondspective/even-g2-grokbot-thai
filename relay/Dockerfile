FROM python:3.13-slim
WORKDIR /srv
ENV PYTHONUNBUFFERED=1 PORT=8080
# libasound2 + libssl3: the Azure Speech SDK (LIVE_STT=mai) loads them.
RUN apt-get update && apt-get install -y --no-install-recommends libasound2 libssl3 ca-certificates \
 && rm -rf /var/lib/apt/lists/*
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY tools/fetch_voice_models.py ./tools/
RUN python tools/fetch_voice_models.py  # voice matching ("Only my voice")
COPY relay ./relay
COPY server.py .
# Cloud Run sets $PORT; App Runner / EC2 use 8080 by default.
CMD ["sh", "-c", "uvicorn server:app --host 0.0.0.0 --port ${PORT} --proxy-headers --ws-ping-interval 20"]
