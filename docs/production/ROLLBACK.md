# MBWAY.PRO Rollback Procedure

A pre-deployment rollback image and env backup are preserved on AtlasDesk-AWS:
- Rollback Docker image: `mbway-api:rollback-pre-f2499d7`
- Env backup: `/opt/mbway/.env.bak-*` (`chmod 600`)

## Steps
1. Restore `.env` if needed: `cp -p /opt/mbway/.env.bak-<timestamp> /opt/mbway/.env && chmod 600 /opt/mbway/.env`
2. Point `/opt/mbway/redeploy-mbway.sh` to `mbway-api:rollback-pre-f2499d7`
3. Run `bash /opt/mbway/redeploy-mbway.sh`
4. Verify `curl -sS https://api.mbway.pro/health/ready` returns `200`.
*(Migrations `0014` and `0015` are additive and backward-compatible; do not drop tables on rollback.)*
