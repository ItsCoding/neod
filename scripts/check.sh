#!/bin/sh
set -e

pnpm exec biome check .
pnpm exec tsc -b
pnpm exec tsc -p apps/server/tsconfig.test.json
pnpm exec vitest run --passWithNoTests --project unit --project contract --project integration-real
pnpm --filter @neo/web test
