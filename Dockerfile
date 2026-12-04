FROM node:24-bookworm-slim AS build
WORKDIR /src
COPY package.json package-lock.json tsconfig.json ./
RUN npm ci
COPY src ./src
COPY test ./test
RUN npx tsc -p tsconfig.json

FROM node:24-bookworm-slim
WORKDIR /src
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --from=build /src/dist ./dist
COPY public ./public
COPY filters ./filters
RUN chown -R node:node /src
USER node
EXPOSE 8200
CMD ["node", "dist/src/main.js"]
