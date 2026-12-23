# Workflow Plan (Draft)

This folder contains **draft** workflows. They are intentionally safe:
- No automatic production deploy on push/merge.
- No PR is created automatically.
- Production deploy workflow is manual (`workflow_dispatch`) and uses GitHub Environment `production` for approval.

## Files
- `deploy-production.yml` - manual production deploy workflow (approval-gated by Environment).
- `ci-checks.yml` - manual checks draft (can be enabled for PRs later).

## Before enabling real deployment
1. Add GitHub secrets: `DEPLOY_HOST`, `DEPLOY_USER`, `DEPLOY_SSH_KEY`, optional `DEPLOY_PORT`, `DEPLOY_PATH`.
2. Create GitHub Environment `production` with required reviewers.
3. Add/test an idempotent deploy script in repo (install/update + health checks + rollback).
4. Test on a safe target first.
5. Keep `main` as production-running code; deploy only after approval.
