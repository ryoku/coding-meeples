FROM python:3.12-slim

# git serve a ConfigSource: la versione della configurazione è il commit del checkout montato.
RUN apt-get update \
 && apt-get install -y --no-install-recommends git \
 && rm -rf /var/lib/apt/lists/* \
 && git config --system --add safe.directory '*'

WORKDIR /app
COPY pyproject.toml README.md ./
COPY src ./src
RUN pip install --no-cache-dir '.[service]'

RUN useradd --create-home --uid 10001 triage
USER triage

# La directory di configurazione è montata in sola lettura: git non deve scrivere l'indice.
ENV GIT_OPTIONAL_LOCKS=0 \
    PYTHONUNBUFFERED=1

EXPOSE 8080
CMD ["triage-service", "serve"]
