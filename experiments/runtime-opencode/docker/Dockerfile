# Immagine del runtime OpenCode per l'esperimento (vedi ../README.md).
# Build: docker build -t rt-exp/opencode:$(cat opencode-version.txt) \
#          --build-arg OPENCODE_VERSION=$(cat opencode-version.txt) docker/
#
# Nessuna credenziale entra nell'immagine: la password del server
# (OPENCODE_PASSWORD) e la API key del provider arrivano solo come variabili
# d'ambiente all'avvio del container.

ARG NODE_VERSION=24.14.1

FROM node:${NODE_VERSION}-bookworm-slim AS node

FROM python:3.12-slim

ARG OPENCODE_VERSION=2.4.2

# git per il workspace; ca-certificates per le chiamate HTTPS del provider.
# ripgrep nel PATH di sistema: senza, gli strumenti grep/glob di OpenCode lo
# scaricano da GitHub in ~/.cache/opencode/bin/rg e poi eseguono quel file,
# che l'agente (stesso uid) puo' sostituire (API-NOTES, punto 12).
RUN apt-get update \
    && apt-get install -y --no-install-recommends git ca-certificates ripgrep \
    && rm -rf /var/lib/apt/lists/*

# Node 24 copiato dall'immagine ufficiale (stessa architettura).
COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=node /usr/local/lib/node_modules /usr/local/lib/node_modules
RUN ln -s ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
    && ln -s ../lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx \
    && node --version && npm --version

# OpenCode v2: il pacchetto npm `@opencode/cli` installa il binario nativo
# della piattaforma tramite le optionalDependencies e il postinstall.
RUN npm install -g --no-fund --no-audit "@opencode/cli@${OPENCODE_VERSION}" \
    && npm cache clean --force \
    && opencode --version

# Dipendenze Python di coding-meeples al TARGET_COMMIT (pyproject.toml:
# dependencies + pytest dall'extra dev).
RUN pip install --no-cache-dir "pydantic>=2.7" "pyyaml>=6" "pathspec>=0.12" "pytest>=8"

RUN useradd --create-home --uid 1000 --shell /bin/bash agent \
    && mkdir -p /workspace \
    && chown agent:agent /workspace

USER agent
WORKDIR /workspace

ENV OPENCODE_DISABLE_AUTOUPDATE=1

EXPOSE 4096

# In ascolto su 0.0.0.0 solo dentro il container: il runner pubblica la porta
# esclusivamente su 127.0.0.1. Con un hostname non di loopback il server
# rifiuta di partire senza OPENCODE_PASSWORD, quindi l'autenticazione è
# sempre attiva.
CMD ["opencode", "serve", "--hostname", "0.0.0.0", "--port", "4096"]
