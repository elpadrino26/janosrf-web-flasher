#!/bin/sh
# Recreate or refresh the test Worker, private R2 bucket and D1 database.
# Requires: wrangler login on the janosrf@proton.me Cloudflare account.
set -e
cd "$(dirname "$0")"

wrangler r2 bucket create janos-private-updates-test || true
wrangler d1 create janos-update-challenges-test || true
echo "If D1 was just created, paste database_id into wrangler.toml [env.test] then:"
echo "  wrangler d1 execute janos-update-challenges-test --env test --remote --file schema.sql"
echo "  openssl rand -hex 32 | wrangler secret put CHALLENGE_KEY --env test"
echo "  wrangler deploy --env test"
echo "Test Worker: https://janos-update-test.janosrf.workers.dev"
echo "Test page:   https://janos-flasher-test.pages.dev"
echo "SITE_ORIGIN must stay https://janos-flasher-test.pages.dev"
echo "Set ../update-config.mjs updateApi to the Worker URL, stage public files, then:"
echo "  wrangler pages deploy DIR --project-name janos-flasher-test --commit-dirty=true"
