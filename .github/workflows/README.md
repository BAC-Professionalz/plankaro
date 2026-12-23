# Workflow Drafts (Safe)

These workflows are drafts and **do not auto-deploy production**.

## Files
- `deploy-production.yml` — manual production deploy workflow.
  - Trigger: `workflow_dispatch` only
  - Requires GitHub Environment `production` (approval gate)
  - Optional pre-deploy backup
  - `run_deploy_script` defaults to `no` until tested
- `ci-checks.yml` — manual checks workflow (PR trigger commented out).

## Safety practices used
- Manual trigger only
- Production environment approval gate
- Concurrency lock
- Secret validation (no secret output)
- Optional pre-deploy backup
- Health checks
- Deploy script disabled by default until tested

## Before real use
1. Configure GitHub Environment `production` with required reviewer(s).
2. Add secrets: `DEPLOY_HOST`, `DEPLOY_USER`, `DEPLOY_SSH_KEY` (+ optional `DEPLOY_PORT`, `DEPLOY_PATH`).
3. Test deploy script on a non-production target.
4. Enable PR checks only when ready.
5. Never enable auto prod deploy on merge.

See `docs/DEPLOYMENT-RUNBOOK.md`.
