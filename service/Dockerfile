# syntax=docker/dockerfile:1
# SourceMedic service image. Build from the service/ directory:
#   docker build -t sourcemedic service
FROM node:24-bookworm-slim AS node-deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

FROM node:24-bookworm-slim
ARG INSTALL_TINKER=0
RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 python3-venv bubblewrap util-linux wabt ca-certificates tini \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY requirements.txt requirements-tinker.txt ./
RUN python3 -m venv /opt/venv \
 && /opt/venv/bin/pip install --no-cache-dir -r requirements.txt \
 && if [ "$INSTALL_TINKER" = "1" ]; then /opt/venv/bin/pip install --no-cache-dir -r requirements-tinker.txt; fi
COPY --from=node-deps /app/node_modules ./node_modules
COPY package.json serve.py ./
COPY config ./config
COPY scripts ./scripts
COPY src ./src
RUN useradd --system --uid 10001 --home-dir /nonexistent --shell /usr/sbin/nologin sourcemedic
USER 10001
ENV PATH=/opt/venv/bin:$PATH \
    PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1
EXPOSE 47822
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s \
  CMD node -e "fetch('http://127.0.0.1:47822/v1/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
ENTRYPOINT ["tini", "--", "python3", "serve.py", "--host", "0.0.0.0"]
CMD ["--mock-mode"]
