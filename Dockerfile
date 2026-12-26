FROM node:24-alpine

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY index.js ./
COPY src ./src

ENV NODE_ENV=production DATA_DIR=/data

# A new volume copies the owner of this folder, so the unprivileged user can write to it.
RUN mkdir -p /data && chown node:node /data
VOLUME /data

USER node
CMD ["node", "index.js"]
