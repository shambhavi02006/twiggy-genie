FROM node:24-slim AS build
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY . .
RUN npm run build && npm prune --omit=dev

FROM node:24-slim
WORKDIR /app
ENV NODE_ENV=production TRUST_PROXY=1
COPY --from=build --chown=node:node /app ./
USER node
EXPOSE 3000
CMD ["node", "server/index.ts"]
