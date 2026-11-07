FROM node:24.23.0-alpine AS dependencies
WORKDIR /srv/chat
RUN npm install --global pnpm@10.34.9
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json ./
RUN pnpm fetch --frozen-lockfile

FROM dependencies AS runtime
COPY . .
RUN CI=true pnpm install --prod --offline --frozen-lockfile
USER node
CMD ["node", "apps/gateway/src/main.ts"]

FROM dependencies AS dashboard-build
COPY . .
RUN pnpm install --offline --frozen-lockfile
RUN pnpm --filter @live-chat/dashboard build

FROM nginx:1.30.8-alpine AS edge
COPY infrastructure/nginx/chat.conf /etc/nginx/conf.d/default.conf
COPY --from=dashboard-build /srv/chat/apps/dashboard/dist /usr/share/nginx/html
