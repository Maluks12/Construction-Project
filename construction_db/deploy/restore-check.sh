#!/bin/bash
# The restore drill's check (G38, RESTORE.md). Run as root on the EC2 host by
# the restore-drill workflow through SSM Run Command:
#
#   restore-check.sh <restored instance endpoint> <its master secret ARN>
#
# Runs /restorecheck from the deployed image as the restored instance's
# master user, whose password is read from Secrets Manager here and passed
# by name (-e PGPASSWORD), never as an argument. Prints the JSON report.
set -euo pipefail
set +x

HOST=${1:?usage: restore-check.sh <endpoint> <secret arn>}
SECRET_ARN=${2:?usage: restore-check.sh <endpoint> <secret arn>}
REGION=af-south-1
DIR=/opt/siteproof

fail() { echo "restore-check: FAILED: $*" >&2; exit 1; }
[[ $HOST =~ ^siteproof-restore-[a-z0-9-]+\.[a-z0-9.-]+\.rds\.amazonaws\.com$ ]] || fail "not a drill instance: $HOST"
[[ -f $DIR/deployed ]] || fail "nothing deployed yet ($DIR/deployed)"
IMAGE=$(cat "$DIR/deployed")

DB_NAME=$(aws ssm get-parameter --region "$REGION" --name /siteproof/prod/DB_NAME --query Parameter.Value --output text)
JSON=$(aws secretsmanager get-secret-value --region "$REGION" --secret-id "$SECRET_ARN" --query SecretString --output text)
DB_USER=$(printf '%s' "$JSON" | python3 -c 'import json,sys; print(json.load(sys.stdin)["username"])')
PGPASSWORD=$(printf '%s' "$JSON" | python3 -c 'import json,sys; print(json.load(sys.stdin)["password"])')
export PGPASSWORD
unset JSON
[[ $DB_USER =~ ^[a-z_][a-z0-9_]*$ ]] || fail "unexpected master user name"

docker run --rm --network siteproof_backend --read-only --cap-drop ALL \
	-e DATABASE_URL="postgres://$DB_USER@$HOST:5432/$DB_NAME?sslmode=verify-full&sslrootcert=/etc/ssl/rds/global-bundle.pem" \
	-e PGPASSWORD --entrypoint /restorecheck "$IMAGE"
