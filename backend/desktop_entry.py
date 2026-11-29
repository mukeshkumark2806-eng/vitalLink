"""Entrypoint for running or packaging the VitalLink FastAPI backend."""

import os
import uvicorn

import server


def main() -> None:
    host = os.environ.get("VITALLINK_HOST", "127.0.0.1")
    port = int(os.environ.get("VITALLINK_PORT", "8001"))
    uvicorn.run(server.app, host=host, port=port, log_level="info")


if __name__ == "__main__":
    main()
