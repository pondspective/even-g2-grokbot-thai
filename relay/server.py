"""Entry point: `uvicorn server:app --host 0.0.0.0 --port 8080`."""

from relay.main import create_app

app = create_app()
