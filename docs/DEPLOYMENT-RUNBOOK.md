# Planka Production Deploy Runbook (Draft)

This runbook is for deploying tested changes from `dev` to production safely.

## Principles
- **Do not auto-deploy production.**
- `dev` = tested on dev VM. `main` = production-running code.
- No secrets in git.
- Backup before production changes.
- Manual approval before production deploy.

## Before Deploy
1. Confirm change was tested on dev VM (`192.168.2.86`).
2. Ensure PR `dev` -> `main` is reviewed and includes:
   - what changed
   - DB impact/migrations
   - risk
   - rollback steps
   - dev test evidence
3. Take production backup (approved by you first):
   - `sudo /usr/local/bin/planka-backup.sh`
4. Confirm backup folder exists in `/var/backups/planka-weekly/<date>/`.

## GitHub Setup (one-time)
1. Create Environment `production` with required reviewer(s).
2. Add secrets:
   - `DEPLOY_HOST`
   - `DEPLOY_USER`
   - `DEPLOY_SSH_KEY`
   - optional: `DEPLOY_PORT`, `DEPLOY_PATH`, `BASE_URL`, `TZ_NAME`
3. Keep workflow manual (`workflow_dispatch`).

## Deploy (Manual)
1. Open GitHub Actions -> **Deploy Production (Manual Approval)**.
2. Click **Run workflow**.
3. Inputs:
   - `target_ref`: `main` (or approved tag/sha)
   - `run_backup`: `yes`
   - `run_deploy_script`: `no` until install script is tested; then `yes`
4. Approve the production environment prompt.
5. Wait for health checks.

## After Deploy (Verify)
- Planka UI loads.
- Login works.
- Boards/cards load.
- New feature works.
- If Insights/Reports deployed: `/insights/health` OK and UI panel works.
- Timers/services expected are active/enabled.

## Rollback
1. Stop/disable broken new service changes if needed.
2. Re-deploy previous known-good ref via manual workflow.
3. If data/schema issue:
   - restore DB from `/var/backups/planka-weekly/<date>/planka-db.dump`
   - restore attachments from `planka-data.tar.gz` if needed
   - restore configs/units from backup folder
4. Re-run health checks and confirm user-visible functionality.

## Important
- Do not run production deploy without explicit approval.
- Do not print or commit secrets.
- Do not enable sensitive timers without explicit approval.
