#!/bin/bash
# Deploys one image to the EC2 host (DEPLOY D5, D6). Run as root by the CI
# deploy job through SSM Run Command, from /opt/siteproof/release/ with
# compose.prod.yaml beside it:
#
#   deploy.sh ghcr.io/maluks12/construction-project@sha256:<64 hex>
#
# Steps: write the env files from SSM Parameter Store (0600, never printed),
# pull the image, run migrate preflight and up as the RDS master user (its
# password read from Secrets Manager into this process only), start the
# stack, wait for /healthz, record the digest.
set -euo pipefail
set +x # never trace: values below are secrets

IMAGE=${1:?usage: deploy.sh <image@sha256:digest>}
REGION=af-south-1
PARAMS=/siteproof/prod/
DIR=/opt/siteproof
RELEASE=$(cd "$(dirname "$0")" && pwd)

log() { echo "deploy: $*"; }
fail() { echo "deploy: FAILED: $*" >&2; exit 1; }

[[ $IMAGE =~ ^ghcr\.io/maluks12/construction-project@sha256:[0-9a-f]{64}$ ]] ||
	fail "image must be ghcr.io/maluks12/construction-project@sha256:<digest>, got $IMAGE"
for cmd in aws docker python3 flock; do
	command -v "$cmd" >/dev/null || fail "$cmd is not installed"
done

install -d -m 0700 -o root -g root "$DIR"
# One deploy at a time on this host, whatever the workflow's concurrency.
exec 9>"$DIR/deploy.lock"
flock -w 900 9 || fail "another deploy holds the lock"

export SITEPROOF_IMAGE=$IMAGE
compose() { docker compose -f "$RELEASE/compose.prod.yaml" "$@"; }

log "writing env files from $PARAMS"
umask 077
# The parameters' JSON goes straight into python, which writes the files;
# no value reaches the command line, the environment of another process or
# this log.
aws ssm get-parameters-by-path --region "$REGION" --path "$PARAMS" --recursive --with-decryption --output json |
	python3 "$RELEASE/envfiles.py" "$PARAMS" "$DIR"
chmod 0600 "$DIR/app.env" "$DIR/tunnel.env"
chown root:root "$DIR/app.env" "$DIR/tunnel.env"

param() {
	aws ssm get-parameter --region "$REGION" --name "$PARAMS$1" --with-decryption --query Parameter.Value --output text
}

log "pulling $IMAGE"
GHCR_USER=$(param GHCR_USER)
param GHCR_TOKEN | docker login ghcr.io --username "$GHCR_USER" --password-stdin >/dev/null
trap 'docker logout ghcr.io >/dev/null 2>&1 || true' EXIT
compose pull --quiet
docker logout ghcr.io >/dev/null

# The schema's owner: the RDS master user, whose password RDS rotates in
# Secrets Manager. Read now, held in this shell only, passed by name (-e
# PGPASSWORD) so it never appears in a process listing.
log "migrating"
SECRET_ARN=$(param DB_MASTER_SECRET_ARN)
DB_HOST=$(param DB_HOST)
DB_NAME=$(param DB_NAME)
MASTER_JSON=$(aws secretsmanager get-secret-value --region "$REGION" --secret-id "$SECRET_ARN" --query SecretString --output text)
# printf is a shell builtin: the JSON is never an argument.
DB_USER=$(printf '%s' "$MASTER_JSON" | python3 -c 'import json,sys; print(json.load(sys.stdin)["username"])')
PGPASSWORD=$(printf '%s' "$MASTER_JSON" | python3 -c 'import json,sys; print(json.load(sys.stdin)["password"])')
export PGPASSWORD
unset MASTER_JSON
[[ $DB_USER =~ ^[a-z_][a-z0-9_]*$ ]] || fail "unexpected master user name"
OWNER_URL="postgres://$DB_USER@$DB_HOST:5432/$DB_NAME?sslmode=verify-full&sslrootcert=/etc/ssl/rds/global-bundle.pem"
compose --profile tools run --rm -e DATABASE_URL="$OWNER_URL" -e PGPASSWORD migrate preflight
compose --profile tools run --rm -e DATABASE_URL="$OWNER_URL" -e PGPASSWORD migrate up
unset PGPASSWORD

log "starting"
compose up -d --remove-orphans

log "waiting for /healthz"
healthy=false
for _ in $(seq 1 30); do
	# A curl container on the edge network: the API publishes no port.
	if docker run --rm --network siteproof_edge \
		curlimages/curl@sha256:935d9100e9ba842cdb060de42472c7ca90cfe9a7c96e4dacb55e79e560b3ff40 \
		-fsS --max-time 3 http://api:8080/healthz >/dev/null 2>&1; then
		healthy=true
		break
	fi
	sleep 2
done
if [[ $healthy != true ]]; then
	compose ps
	compose logs --no-color --tail 50 api worker
	fail "the API did not answer /healthz within 60 seconds"
fi

[[ -f $DIR/deployed ]] && cp "$DIR/deployed" "$DIR/deployed.previous"
echo "$IMAGE" >"$DIR/deployed"
docker image prune --force --filter "until=168h" >/dev/null || true
log "deployed $IMAGE"
