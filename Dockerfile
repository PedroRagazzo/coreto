# Imagem de produção do Coreto: um container entrega o site, a API e o socket.io.
# Ao iniciar, aplica as migrations no banco (DATABASE_URL) e sobe o servidor.
#
#   docker build -t coreto .
#   docker run -p 3000:3000 -e DATABASE_URL=postgresql://... -v coreto-uploads:/data/uploads coreto
#
# Backup: o servidor copia o banco para /data/backups todo dia (server/src/backup.ts); `npm run backup -w server` faz uma agora.

FROM node:24-bookworm-slim AS base
# OpenSSL: o motor de migrations do Prisma precisa dele.
# postgresql-client-17, do repositório oficial do PostgreSQL: pg_dump da mesma versão do banco, para os backups.
RUN apt-get update \
  && apt-get install -y --no-install-recommends openssl ca-certificates curl \
  && install -d /usr/share/postgresql-common/pgdg \
  && curl -fsSL -o /usr/share/postgresql-common/pgdg/apt.postgresql.org.asc https://www.postgresql.org/media/keys/ACCC4CF8.asc \
  && echo "deb [signed-by=/usr/share/postgresql-common/pgdg/apt.postgresql.org.asc] https://apt.postgresql.org/pub/repos/apt bookworm-pgdg main" \
    > /etc/apt/sources.list.d/pgdg.list \
  && apt-get update \
  && apt-get install -y --no-install-recommends postgresql-client-17 \
  && apt-get purge -y curl \
  && apt-get autoremove -y \
  && rm -rf /var/lib/apt/lists/*
WORKDIR /app

# yt-dlp, o programa que o bot de música usa para ler o áudio de links do YouTube: o binário único
# oficial (sem Python), com versão e soma de verificação fixas. O YouTube muda com frequência e o
# yt-dlp acompanha: para atualizar, troque a versão e as duas somas (arquivo SHA2-256SUMS da release).
FROM base AS ytdlp
ARG YTDLP_VERSION=2026.11.23
ARG YTDLP_SHA256_AMD64=249ddb058234276bc449b9cd9492aad9f133bda5923c61a9e39983ae114ef17d
ARG YTDLP_SHA256_ARM64=fb847a2e4a9ddc8cf5fcfb4bb7f42ba8969ecf72068def0278074f9d300bd13c
RUN apt-get update \
  && apt-get install -y --no-install-recommends curl \
  && case "$(uname -m)" in \
       x86_64) file=yt-dlp_linux; sha=$YTDLP_SHA256_AMD64 ;; \
       aarch64) file=yt-dlp_linux_aarch64; sha=$YTDLP_SHA256_ARM64 ;; \
       *) echo "sem yt-dlp para $(uname -m)" >&2; exit 1 ;; \
     esac \
  && curl -fsSL -o /yt-dlp "https://github.com/yt-dlp/yt-dlp/releases/download/${YTDLP_VERSION}/${file}" \
  && echo "${sha}  /yt-dlp" | sha256sum -c - \
  && chmod 755 /yt-dlp

FROM base AS manifests
COPY package.json package-lock.json ./
COPY server/package.json server/
COPY client/package.json client/
COPY shared/package.json shared/

FROM manifests AS deps
RUN npm ci

FROM deps AS build
COPY . .
RUN npm run build -w client && npm run db:generate -w server

# Só o que o servidor usa enquanto roda: sem as ferramentas de desenvolvimento e sem as bibliotecas do site, que já
# saem compiladas em client/dist.
FROM manifests AS prod-deps
RUN npm ci --omit=dev --workspace server

FROM base
# ffmpeg converte o áudio do bot de música (yt-dlp -> PCM). O WebRTC do bot vem pronto no npm
# (@roamhq/wrtc) e pede a libasound2.
RUN apt-get update \
  && apt-get install -y --no-install-recommends ffmpeg libasound2 \
  && rm -rf /var/lib/apt/lists/*
COPY --from=ytdlp /yt-dlp /usr/local/bin/yt-dlp
ENV NODE_ENV=production \
    SERVER_PORT=3000 \
    UPLOAD_DIR=/data/uploads \
    BACKUP_DIR=/data/backups \
    CLIENT_DIST=/app/client/dist
# Cada versão publicada guarda no disco as camadas que mudaram. Por isso as bibliotecas (centenas de MB) ficam numa
# camada própria, reaproveitada enquanto as dependências forem as mesmas, e abaixo dela vai só o que muda sempre.
COPY --from=prod-deps --chown=node:node /app /app
COPY --from=build --chown=node:node /app/server/src server/src
COPY --from=build --chown=node:node /app/server/scripts server/scripts
COPY --from=build --chown=node:node /app/server/prisma server/prisma
COPY --from=build --chown=node:node /app/server/prisma.config.ts /app/server/tsconfig.json server/
COPY --from=build --chown=node:node /app/shared/src shared/src
COPY --from=build --chown=node:node /app/client/dist client/dist
RUN mkdir -p /data/uploads /data/backups && chown -R node:node /data
USER node
EXPOSE 3000
VOLUME ["/data/uploads", "/data/backups"]
HEALTHCHECK --interval=30s --timeout=5s --start-period=40s --retries=3 \
  CMD node -e "fetch('http://localhost:' + (process.env.SERVER_PORT || 3000) + '/health').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"
CMD ["sh", "-c", "npm run db:deploy -w server && exec node --import tsx server/src/index.ts"]
