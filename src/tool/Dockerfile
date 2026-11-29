# Sandbox for the python tool. The agent's code runs here, never on the host.
# /files is the one folder the agent can read and write; docker compose mounts a volume there.
FROM python:3.13-slim

RUN pip install --no-cache-dir numpy pandas pyarrow polars openpyxl scipy networkx
RUN pip install --no-cache-dir pypdf

RUN useradd --create-home --uid 1000 agent \
    && mkdir /files \
    && chown agent:agent /files

USER agent
WORKDIR /files

# Stay up so the tool can `docker exec` one script after another.
CMD ["sleep", "infinity"]
