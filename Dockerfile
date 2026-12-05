FROM node:22-alpine AS build
WORKDIR /app
COPY . .
ARG VITE_AGENT_TRANSPORT=sse
ARG VITE_AGENT_API_URL=/api/agent/stream
ARG VITE_API_BASE_URL=
# 容器内默认直连 npmjs 常超时；需要通过代理/镜像源时用 --build-arg 覆盖
ARG NPM_REGISTRY=https://registry.npmjs.org
ARG BUILD_SHA=dev
ENV VITE_BUILD_SHA=$BUILD_SHA
ENV VITE_AGENT_TRANSPORT=$VITE_AGENT_TRANSPORT
ENV VITE_AGENT_API_URL=$VITE_AGENT_API_URL
ENV VITE_API_BASE_URL=$VITE_API_BASE_URL
RUN npm config set registry "$NPM_REGISTRY" && npm ci && npm run build

FROM nginx:1.27-alpine
COPY deploy/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /app/dist /usr/share/nginx/html
EXPOSE 80
