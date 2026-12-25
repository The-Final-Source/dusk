FROM node:20-alpine AS build
RUN corepack enable
WORKDIR /app
COPY . .
RUN pnpm install --frozen-lockfile --filter "@dusk/api..."
RUN pnpm --filter "@dusk/api..." build
RUN mkdir -p packages/api/drizzle
# A self-contained directory: the package, its workspace packages and production dependencies.
RUN pnpm --filter @dusk/api deploy --prod /out

FROM node:20-alpine AS production
WORKDIR /app/packages/api
COPY --from=build /out ./
# The registry serves the canonical intents, found relative to the repo layout.
COPY --from=build /app/packages/intents/canonical /app/packages/intents/canonical
EXPOSE 3001
CMD ["node", "dist/index.js"]
