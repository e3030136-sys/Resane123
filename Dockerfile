# syntax=docker/dockerfile:1
# Resane123 — static site + small request API. No build step is needed inside the
# image: the repository already contains the built HTML/CSS/JS (npm run build).
FROM node:22-alpine AS runtime

LABEL org.opencontainers.image.title="Resane123" \
      org.opencontainers.image.description="گروه جهادی رسانه تراز انقلاب اسلامی — وب‌سایت عمومی و درگاه سامانه جشنواره‌ها" \
      org.opencontainers.image.licenses="Proprietary"

ENV NODE_ENV=production \
    PORT=8080 \
    HOST=0.0.0.0 \
    DATA_DIR=/data \
    SITE_ROOT=/app

WORKDIR /app

# Server runtime + configuration tooling (no npm dependencies are required).
COPY --chown=node:node server ./server
COPY --chown=node:node deploy/docker-entrypoint.sh ./deploy/docker-entrypoint.sh
COPY --chown=node:node src/js/lib ./src/js/lib
COPY --chown=node:node package.json ./

# Built site.
COPY --chown=node:node assets ./assets
COPY --chown=node:node *.html ./
COPY --chown=node:node robots.txt sitemap.xml ./

RUN mkdir -p /data && chown -R node:node /data /app/deploy \
  && chmod 750 /app/deploy/docker-entrypoint.sh

USER node

EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8080)+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

ENTRYPOINT ["/app/deploy/docker-entrypoint.sh"]
