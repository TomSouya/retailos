FROM node:22-alpine AS build
ARG NPM_REGISTRY=https://registry.npmjs.org
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm config set registry "$NPM_REGISTRY" && npm ci
COPY tsconfig.json ./
COPY src ./src
RUN npm run build

FROM node:22-alpine
ARG NPM_REGISTRY=https://registry.npmjs.org
ARG BUILD_SHA=dev
WORKDIR /app
ENV NODE_ENV=production
ENV BUILD_SHA=$BUILD_SHA
COPY package.json package-lock.json ./
RUN npm config set registry "$NPM_REGISTRY" && npm ci --omit=dev
COPY --from=build /app/dist ./dist
EXPOSE 3000
CMD ["node", "dist/main.js"]
