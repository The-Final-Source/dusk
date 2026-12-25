FROM node:20-alpine AS base
RUN corepack enable

FROM base AS build
WORKDIR /app
COPY . .
RUN pnpm install --frozen-lockfile --filter "@dusk/web..."

ARG VITE_AUTH0_DOMAIN
ARG VITE_AUTH0_CLIENT_ID
ARG VITE_AUTH0_AUDIENCE

RUN pnpm --filter "@dusk/web..." build

FROM base AS production
WORKDIR /app
RUN npm install express@4
COPY --from=build /app/packages/web/dist ./dist
COPY --from=build /app/packages/web/web-server.js ./

EXPOSE 3000
CMD ["node", "web-server.js"]
