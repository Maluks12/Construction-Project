# Production runbook (DEPLOY)

What runs where, the one-time AWS, GitHub and Cloudflare setup, deploying
and rolling back, and the go-live checklist. The restore drill has its own
page: [RESTORE.md](RESTORE.md).

Local commands are PowerShell (AWS CLI v2, signed in as an administrator).
Server commands are bash, run through Session Manager with `sudo`.

## What runs where

- **EC2** `i-0e066f64deb2167a2` (siteproof-server, t4g.small, af-south-1a)
  runs [compose.prod.yaml](compose.prod.yaml) as project `siteproof` from
  `/opt/siteproof`:
  - `api`, `worker`: the CI image, by digest;
  - `redis`: rate limits and job claims;
  - `cloudflared`: the only way in.

  Nothing publishes a port, and the security group needs no inbound rule.
- **RDS** `siteproof-db` (PostgreSQL 16.16, 7-day automated backups).
  - The schema's owner is the master user; its password is managed by RDS
    in Secrets Manager and read only at deploy time.
  - The API and worker log in as `siteproof_app`, which RLS binds. Each
    deploy sets that role's password from `APP_DB_PASSWORD`.
  - TLS is `verify-full` against the RDS global CA bundle baked into the
    image.
- **Secrets:** SSM Parameter Store `/siteproof/prod/*` (SecureString, KMS
  `siteproof-app-data`). `deploy.sh` writes two files on each deploy, both
  `root:root 0600` (via [envfiles.py](envfiles.py)):
  - `/opt/siteproof/app.env`: api, worker, migrate;
  - `/opt/siteproof/tunnel.env`: cloudflared, `TUNNEL_TOKEN` only.

  No secret passes through GitHub or its logs.
- **Logs:** container output goes to CloudWatch `/siteproof/prod/app` (30
  days). The audit copies of the access logs go to `/siteproof/prod/audit`
  (G37, written by the worker's `audit_ship` job).
- **Deploys:** a push to `main` runs CI, pushes the image to GHCR, then
  [deploy.yml](../../.github/workflows/deploy.yml). That workflow:
  1. assumes `siteproof-deploy` through OIDC;
  2. sends this commit's compose file and scripts to the instance with SSM
     Run Command;
  3. runs [deploy.sh](deploy.sh), which:
     - writes the env files;
     - pulls the image;
     - runs `migrate preflight` and `migrate up`;
     - starts the stack;
     - waits for `/healthz`;
     - records the digest in `/opt/siteproof/deployed`.

## One-time setup

Set these once in PowerShell. The account id is your own:

```powershell
$Account = (aws sts get-caller-identity --query Account --output text)
$Region  = "af-south-1"
$Repo    = "Maluks12/Construction-Project"
$KeyArn  = (aws kms describe-key --key-id alias/siteproof-app-data --region $Region --query KeyMetadata.Arn --output text)
$Instance = "i-0e066f64deb2167a2"
```

### 1. GitHub OIDC provider

```powershell
aws iam create-open-id-connect-provider --url https://token.actions.githubusercontent.com --client-id-list sts.amazonaws.com
```

(If it exists already, `aws iam list-open-id-connect-providers` shows it.)

### 2. Role `siteproof-deploy` (the deploy job)

The trust policy admits only this repository's `production` environment.
The `sub` match is exact and case-sensitive.

```powershell
@"
{"Version":"2012-10-17","Statement":[{"Effect":"Allow",
 "Principal":{"Federated":"arn:aws:iam::${Account}:oidc-provider/token.actions.githubusercontent.com"},
 "Action":"sts:AssumeRoleWithWebIdentity",
 "Condition":{"StringEquals":{
   "token.actions.githubusercontent.com:aud":"sts.amazonaws.com",
   "token.actions.githubusercontent.com:sub":"repo:${Repo}:environment:production"}}}]}
"@ | Out-File -Encoding ascii deploy-trust.json
aws iam create-role --role-name siteproof-deploy --assume-role-policy-document file://deploy-trust.json

@"
{"Version":"2012-10-17","Statement":[
 {"Effect":"Allow","Action":"ssm:SendCommand","Resource":[
   "arn:aws:ssm:${Region}::document/AWS-RunShellScript",
   "arn:aws:ec2:${Region}:${Account}:instance/${Instance}"]},
 {"Effect":"Allow","Action":["ssm:GetCommandInvocation","ssm:ListCommandInvocations"],"Resource":"*"}]}
"@ | Out-File -Encoding ascii deploy-policy.json
aws iam put-role-policy --role-name siteproof-deploy --policy-name deploy --policy-document file://deploy-policy.json
```

### 3. Role `siteproof-restore-drill`

See [RESTORE.md](RESTORE.md), "Setup".

### 4. The instance's role

Add these to the role on the instance's profile. It already has
`AmazonSSMManagedInstanceCore`, since Session Manager works.

- `$MasterSecretArn` is `aws rds describe-db-instances --db-instance-identifier siteproof-db --query "DBInstances[0].MasterUserSecret.SecretArn" --output text`.
- `$MasterSecretKey` is the KMS key that secret uses:
  `aws secretsmanager describe-secret --secret-id $MasterSecretArn --query KmsKeyId`.
  If it is empty, the secret uses `aws/secretsmanager`, and no key
  statement is needed for it.

```powershell
@"
{"Version":"2012-10-17","Statement":[
 {"Sid":"Params","Effect":"Allow","Action":["ssm:GetParametersByPath","ssm:GetParameter"],
  "Resource":["arn:aws:ssm:${Region}:${Account}:parameter/siteproof/prod","arn:aws:ssm:${Region}:${Account}:parameter/siteproof/prod/*"]},
 {"Sid":"ParamsKey","Effect":"Allow","Action":"kms:Decrypt","Resource":"$KeyArn",
  "Condition":{"StringEquals":{"kms:ViaService":"ssm.${Region}.amazonaws.com"}}},
 {"Sid":"MasterSecret","Effect":"Allow","Action":"secretsmanager:GetSecretValue","Resource":"$MasterSecretArn"},
 {"Sid":"DrillSecrets","Effect":"Allow","Action":"secretsmanager:GetSecretValue","Resource":"arn:aws:secretsmanager:${Region}:${Account}:secret:rds!db-*",
  "Condition":{"StringLike":{"secretsmanager:ResourceTag/aws:rds:primaryDBInstanceArn":"arn:aws:rds:${Region}:${Account}:db:siteproof-restore-*"}}},
 {"Sid":"Logs","Effect":"Allow","Action":["logs:CreateLogStream","logs:PutLogEvents"],
  "Resource":["arn:aws:logs:${Region}:${Account}:log-group:/siteproof/prod/app:*","arn:aws:logs:${Region}:${Account}:log-group:/siteproof/prod/audit:*"]}]}
"@ | Out-File -Encoding ascii instance-policy.json
aws iam put-role-policy --role-name <instance role name> --policy-name siteproof-runtime --policy-document file://instance-policy.json
```

Notes on this policy:

- **No log permission beyond those two.** No `DeleteLogGroup`,
  `DeleteLogStream` or `PutRetentionPolicy`: nothing on the box can shorten
  or erase the audit copy (G37).
- **The `DrillSecrets` statement** matches the tag RDS puts on the secrets
  it manages. Confirm the tag key on the first drill:
  `aws secretsmanager describe-secret --secret-id <arn> --query Tags`.
- **The S3 statement** for the smoke buckets is in "Smoke test" below.

**The containers use the instance role through IMDSv2.** Docker's bridge
adds one network hop, so raise the hop limit to 2. Otherwise the API and
worker find no credentials (S3, CloudWatch):

```powershell
aws ec2 modify-instance-metadata-options --instance-id $Instance --http-tokens required --http-put-response-hop-limit 2 --region $Region
```

### 5. Log groups

```powershell
aws logs create-log-group --log-group-name /siteproof/prod/app --region $Region
aws logs put-retention-policy --log-group-name /siteproof/prod/app --retention-in-days 30 --region $Region
aws logs create-log-group --log-group-name /siteproof/prod/audit --region $Region
```

**`/siteproof/prod/audit` has no retention policy, so it never expires, FOR
NOW.** It is to be set to the evidence retention once the practitioner
decides. Its events hold IP addresses and user agents, which are personal
information under POPIA, so "never" is not the final answer. Setting it
needs an administrator; the instance role can't.

### 6. SSM parameters

All under `/siteproof/prod/`, as SecureString with the app key. A value may
not contain a single quote or a newline (`envfiles.py` refuses it, naming
only the parameter).

```powershell
function Set-Param($Name, $Value) {
  aws ssm put-parameter --region $Region --name "/siteproof/prod/$Name" --type SecureString --key-id alias/siteproof-app-data --value $Value --overwrite | Out-Null
}
Set-Param JWT_SECRET ([Convert]::ToBase64String([Security.Cryptography.RandomNumberGenerator]::GetBytes(48)))
# siteproof_app's password: hex, 64 characters (migrate wants 32+ printable ASCII).
Set-Param APP_DB_PASSWORD (-join ([Security.Cryptography.RandomNumberGenerator]::GetBytes(32) | ForEach-Object { $_.ToString("x2") }))
Set-Param DB_HOST (aws rds describe-db-instances --db-instance-identifier siteproof-db --query "DBInstances[0].Endpoint.Address" --output text)
Set-Param DB_NAME siteproof
Set-Param DB_MASTER_SECRET_ARN $MasterSecretArn
# SES Mail Manager authenticated ingress endpoint (af-south-1; see below). URL-encode both parts.
Set-Param SMTP_URL ("smtp://" + [uri]::EscapeDataString($SmtpUser) + ":" + [uri]::EscapeDataString($SmtpPassword) + "@x4zq77hkra65.mail-manager-smtp.af-south-1.amazonaws.com:587?from=noreply@selfhawktech.com")
Set-Param TUNNEL_TOKEN $TunnelToken        # Cloudflare, step 8
Set-Param GHCR_USER maluks12
Set-Param GHCR_TOKEN $GhcrToken            # a classic PAT with read:packages only
# The smoke buckets until go-live (D13); then the real ones.
# TODO(d-bucket, d-exportbucket): the real bucket names and EVIDENCE_LOCK_MODE (the practitioner's call).
Set-Param S3_BUCKET siteproof-smoke-evidence
Set-Param S3_EXPORT_BUCKET siteproof-smoke-exports
Set-Param EVIDENCE_LOCK_MODE GOVERNANCE
```

The `$Smtp…`, `$TunnelToken` and `$GhcrToken` variables are yours to fill,
for example with `Read-Host`. Values aren't kept in the PowerShell
history, but the command lines are.

**SMTP in af-south-1.** af-south-1 is an opt-in region. There, SES SMTP is
a Mail Manager authenticated ingress endpoint, not
`email-smtp.af-south-1.amazonaws.com`.
- **The host:** SES console → Mail Manager → Ingress endpoints, the
  endpoint of type **Authenticated**. Today's is
  `x4zq77hkra65.mail-manager-smtp.af-south-1.amazonaws.com`, port 587
  (STARTTLS, which the worker requires before it authenticates).
- **The username and password:** that endpoint's own SMTP credentials, set
  on it in the same page. These are not IAM SMTP credentials.
- **The sender:** `noreply@selfhawktech.com`, a verified identity.
- **Encoding:** the password can hold `/`, `+` and `=`, so it is
  URL-encoded. The worker decodes it.

These values were tested on 4 Dec with `internal/platform/mail`. If the
endpoint is recreated, its host and credentials change: set the parameter
again and redeploy.

Fixed values are in the compose file, not here:

- `APP_ENV=production`;
- `REDIS_URL`;
- `S3_REGION`;
- `TRUSTED_PROXIES=192.168.240.2/32` (cloudflared);
- `CLIENT_IP_HEADER=CF-Connecting-IP`;
- `EMAIL_MODE=smtp`;
- `AUDIT_LOG_GROUP`.

### 7. GitHub

Settings → Environments:

- **`production`:**
  - deployment branches: `main` only;
  - variables: `AWS_REGION=af-south-1`,
    `AWS_DEPLOY_ROLE_ARN=arn:aws:iam::<account>:role/siteproof-deploy`,
    `EC2_INSTANCE_ID=i-0e066f64deb2167a2`.
- **`restore-drill`:**
  - variables: `AWS_REGION`, `EC2_INSTANCE_ID`, and
    `AWS_RESTORE_ROLE_ARN=arn:aws:iam::<account>:role/siteproof-restore-drill`.

The GHCR package `construction-project` stays private.

### 8. Cloudflare

1. Zero Trust → Networks → Tunnels → Create a tunnel (Cloudflared), named
   `siteproof-prod`. Copy the token from the install command into
   `TUNNEL_TOKEN` (step 6). Don't run the install command on the server:
   the compose file runs cloudflared.
2. When the domain exists, add a public hostname: `api.<domain>` → service
   `HTTP`, URL `api:8080`.
3. Add a free external uptime check on `https://api.<domain>/healthz/jobs`
   (503 means a job is stale, or a write has been open for over 5 minutes).

### 9. On the server, once (Session Manager)

```bash
sudo snap install aws-cli --classic        # if `aws --version` fails
docker compose version && python3 --version && flock --version
sudo install -d -m 0700 /opt/siteproof
# The database and pg_monitor for the master user (sync_oldest_write_age, sync_epoch).
DB_HOST=$(aws ssm get-parameter --region af-south-1 --name /siteproof/prod/DB_HOST --query Parameter.Value --output text)
ARN=$(aws ssm get-parameter --region af-south-1 --name /siteproof/prod/DB_MASTER_SECRET_ARN --with-decryption --query Parameter.Value --output text)
JSON=$(aws secretsmanager get-secret-value --region af-south-1 --secret-id "$ARN" --query SecretString --output text)
export PGUSER=$(printf '%s' "$JSON" | python3 -c 'import json,sys; print(json.load(sys.stdin)["username"])')
export PGPASSWORD=$(printf '%s' "$JSON" | python3 -c 'import json,sys; print(json.load(sys.stdin)["password"])')
unset JSON
sudo -E docker run --rm -e PGUSER -e PGPASSWORD postgres:16-alpine psql "host=$DB_HOST dbname=postgres sslmode=require" \
  -c "CREATE DATABASE siteproof" -c "GRANT pg_monitor TO CURRENT_USER"
unset PGPASSWORD
```

`CREATE DATABASE` fails harmlessly if the instance was created with that
database. The first deploy's `migrate preflight` then checks the rest:

- CREATEROLE;
- CREATE on `public`;
- pg_monitor;
- `pg_control_system()`;
- no forced RLS.

It stops the deploy if anything is missing.

## Deploying

- **Automatic:** a merge to `main`. CI's workflow concurrency never cancels a
  run on `main`, and the deploy job's own group `deploy-production` queues.
  On the server, `deploy.sh` also holds a `flock`.
- **By hand or to roll back:** Actions → Deploy → Run workflow, with a digest.
  `/opt/siteproof/deployed.previous` on the server holds the previous image.

  Migrations are forward-only, so roll back only to an image that works on
  the current schema. Every migration so far only adds.
- **What a failed deploy leaves:**
  - before `compose up`, the old containers keep running;
  - after it, the job prints the API's and worker's last log lines.
- **The SSM command** carries the files gzipped and base64-encoded (about
  7 KB). A documented limit on `AWS-RunShellScript`'s `commands` wasn't
  found. If a send is ever refused for size, check with
  `aws ssm describe-document --name AWS-RunShellScript`.

## Operations

- **Logs:** CloudWatch `/siteproof/prod/app`, one stream per service (`api`,
  `worker`, `redis`, `cloudflared`).
- **Rotate `APP_DB_PASSWORD`:** set the parameter, then redeploy (Deploy →
  Run workflow with `cat /opt/siteproof/deployed`'s digest). `migrate up`
  sets the new verifier, and Compose recreates the API and worker with the
  new `DATABASE_URL`.
- **Rotate `JWT_SECRET`:** the same; every session is signed out.
- **The RDS CA bundle:** the Dockerfile pins
  `https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem` by
  SHA-256. When AWS rotates it, the image build fails on the checksum. That
  is intended: nothing unreviewed becomes trusted. To update it:
  1. download the bundle;
  2. check its certificates: `openssl crl2pkcs7 -nocrl -certfile global-bundle.pem | openssl pkcs7 -print_certs -noout`;
  3. put the new `sha256` in the `ADD --checksum`.
- **Redis** keeps no data that matters. On a full disk or memory it refuses
  writes (`noeviction`). The API then lets requests through and logs `rate
  limit unavailable`, and the worker's job claims fail until it recovers.

## Smoke test before the buckets exist (D13)

1. Create two throwaway buckets in af-south-1:
   - `siteproof-smoke-evidence` with Object Lock, default retention
     GOVERNANCE 1 day, versioning on;
   - `siteproof-smoke-exports`, versioning on.
2. Give the instance role a temporary inline policy, `siteproof-smoke`, on
   just those two:
   - `s3:GetObject`, `s3:GetObjectVersion`, `s3:PutObject`,
     `s3:GetObjectRetention` and `s3:GetObjectAttributes` on `bucket/*`;
   - `s3:GetBucketObjectLockConfiguration` and `s3:ListBucket` on the
     buckets.
3. Deploy, then run the smoke test with a dedicated organisation
   (`Smoke Test (Pty) Ltd`). Walk through:
   1. signup, invite and accept;
   2. a photo upload, complete and view;
   3. a sync push;
   4. an audit pack.

   Check that the access-log rows appear in `/siteproof/prod/audit` within
   two minutes, with the phone's real IP. Then trip a rate limit: 11 wrong
   logins for one email give 429.

## Go-live checklist

1. **Drop and recreate the `siteproof` database** (Session Manager, as in
   setup step 9, with `DROP DATABASE siteproof` first). The smoke evidence
   rows are frozen and point at a bucket that is going away.
2. Remove the `siteproof-smoke` policy from the instance role, and empty and
   delete the smoke buckets (GOVERNANCE lets an administrator bypass).
3. **TODO (d-bucket, d-exportbucket, d-iam, d-s3log; not in this PR):**
   - set `S3_BUCKET`, `S3_EXPORT_BUCKET` and `EVIDENCE_LOCK_MODE` to the
     real buckets;
   - give the instance role their own IAM statements;
   - turn on S3 access logging for the evidence bucket.

   Then redeploy.
4. Confirm `/healthz` and `/healthz/jobs` through the public hostname.
5. Dispatch the restore drill once by hand ([RESTORE.md](RESTORE.md)).
6. Set the audit log group's retention when the evidence retention is
   decided (step 5).
