#!/bin/sh
set -e

pnpm exec biome check .
# the server's types take more than the default heap limit of node
NODE_OPTIONS=--max-old-space-size=4096 pnpm exec tsc -b
NODE_OPTIONS=--max-old-space-size=6144 pnpm exec tsc -p apps/server/tsconfig.test.json
pnpm exec vitest run --passWithNoTests --project unit --project contract --project integration-real
pnpm --filter @neo/web test
