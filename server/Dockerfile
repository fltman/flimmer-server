# DEVELOPMENT ONLY (docker-compose.yml): the source is mounted and watched. A server in
# production is built from server/Dockerfile.production (compose.production.yml).
FROM node:20-alpine

WORKDIR /app

COPY shared/package.json shared/
COPY server/package.json server/

RUN cd shared && npm install && cd ../server && npm install

COPY shared/ shared/
COPY server/ server/

WORKDIR /app/server
CMD ["npx", "--no", "tsx", "watch", "src/index.ts"]
