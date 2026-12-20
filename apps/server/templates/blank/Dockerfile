# Skeleton. Fill it in once the app exists, and keep the contract in README.md:
# the image listens on port 3000 (PORT), answers GET /health with 200 and keeps its data in /data.
#
# Pattern (see the other templates): a build stage with the dev dependencies, a slim final stage.

FROM node:26-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npm run build

FROM node:26-alpine
WORKDIR /app
ENV NODE_ENV=production PORT=3000
# Production dependencies only; copy what the app needs at run time from the build stage.
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
# COPY --from=build /app/dist ./dist
# The app writes under /data (a volume in the prod stack); the node user must own it.
RUN mkdir -p /data && chown node:node /data
USER node
# EXPOSE 3000
# HEALTHCHECK CMD wget -qO- http://127.0.0.1:3000/health || exit 1
# CMD ["node", "dist/index.js"]
