# Plankaro

This repository contains Planka code snapshots by environment.

## Branches
- `main` - production-running code
- `dev` - development-running code

## Environments

### Production (AWS)
- VM: AWS EC2 (Planka production)
- IP: `3.110.44.129`
- URL: `https://planka.bacprofessionalz.com`

### Development
- VM: Proxmox VM
- IP: `192.168.2.86`

## Notes
- Sensitive runtime files are intentionally excluded (`.env`, keys/passwords, DB data, uploads, logs, node_modules).
- Make changes on dev first, test, then move approved changes to production.
