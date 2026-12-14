FROM python:3.13-slim
WORKDIR /srv
ENV PYTHONUNBUFFERED=1 PORT=8080
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY relay ./relay
COPY server.py .
# Cloud Run sets $PORT; App Runner / EC2 use 8080 by default.
CMD ["sh", "-c", "uvicorn server:app --host 0.0.0.0 --port ${PORT} --proxy-headers --ws-ping-interval 20"]
