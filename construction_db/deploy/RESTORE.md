# Restore drill and restore (G38)

## The quarterly drill

[restore-drill.yml](../../.github/workflows/restore-drill.yml) runs at 06:00
SAST on 1 January, April, July and October, and on demand (Actions → Restore
drill → Run workflow). It:

1. **Restores** the latest automated snapshot of `siteproof-db` to
   `siteproof-restore-<run id>`:
   - db.t4g.micro, the same subnet group and security groups;
   - not public, no deletion protection.
2. **Gives it a fresh master password** (`ManageMasterUserPassword`).
   - A restored instance keeps the master password of the day the snapshot
     was taken. Nobody should read that, and it may have rotated since.
   - RDS sets a new random password in a new secret, which it deletes with
     the instance.
3. **Runs `/restorecheck`** from the deployed image on the EC2 host
   ([restore-check.sh](restore-check.sh), through SSM).
   - The host reads the new secret itself, so the password never passes
     through GitHub.
   - The check reads one snapshot as the master user (RLS doesn't bind the
     owner) and reports:
     - the migration version against the image's; a snapshot older than
       the last migration is noted, while a dirty or newer version fails;
     - every table's row count; an empty `organisations`, `users`,
       `org_members` or `sites` fails;
     - every site's evidence chain, walked as the audit pack and `GET
       /v1/sites/:id/chain` do; any break fails, naming the site and the
       reason;
     - every recorded audit-log shipment (000059) recomputed from its rows.
       A mismatch means a log row changed after it was copied to
       CloudWatch.

   The report holds counts, ids and verdicts only, no names or contents. It
   goes into the run's summary: **that summary is the quarterly evidence**.
   Keep the run (or a PDF of it) with the compliance records.
4. **Deletes the instance** (`if: always()`), with no final snapshot, and
   with it the secret.

Cost: a db.t4g.micro for about an hour, four times a year.

## Setup (once)

### Role `siteproof-restore-drill`

Trust: like `siteproof-deploy` ([RUNBOOK.md](RUNBOOK.md) step 2), with
`"token.actions.githubusercontent.com:sub":"repo:Maluks12/Construction-Project:environment:restore-drill"`.

Permissions, PowerShell variables as in the runbook:

```powershell
@"
{"Version":"2012-10-17","Statement":[
 {"Sid":"Read","Effect":"Allow","Action":["rds:DescribeDBSnapshots","rds:DescribeDBInstances"],"Resource":"*"},
 {"Sid":"Restore","Effect":"Allow","Action":["rds:RestoreDBInstanceFromDBSnapshot","rds:AddTagsToResource"],"Resource":[
   "arn:aws:rds:${Region}:${Account}:db:siteproof-restore-*",
   "arn:aws:rds:${Region}:${Account}:snapshot:rds:siteproof-db-*",
   "arn:aws:rds:${Region}:${Account}:subgrp:*",
   "arn:aws:rds:${Region}:${Account}:og:*",
   "arn:aws:rds:${Region}:${Account}:pg:*"]},
 {"Sid":"OnlyDrillInstances","Effect":"Allow","Action":["rds:ModifyDBInstance","rds:DeleteDBInstance"],
  "Resource":"arn:aws:rds:${Region}:${Account}:db:siteproof-restore-*"},
 {"Sid":"ManagedPassword","Effect":"Allow","Action":["secretsmanager:CreateSecret","secretsmanager:TagResource"],
  "Resource":"arn:aws:secretsmanager:${Region}:${Account}:secret:rds!db-*"},
 {"Sid":"EncryptedSnapshot","Effect":"Allow","Action":["kms:CreateGrant","kms:Decrypt","kms:DescribeKey"],"Resource":"$KeyArn",
  "Condition":{"StringEquals":{"kms:ViaService":"rds.${Region}.amazonaws.com"}}},
 {"Sid":"Check","Effect":"Allow","Action":"ssm:SendCommand","Resource":[
   "arn:aws:ssm:${Region}::document/AWS-RunShellScript",
   "arn:aws:ec2:${Region}:${Account}:instance/${Instance}"]},
 {"Sid":"CheckResult","Effect":"Allow","Action":"ssm:GetCommandInvocation","Resource":"*"}]}
"@ | Out-File -Encoding ascii drill-policy.json
aws iam put-role-policy --role-name siteproof-restore-drill --policy-name drill --policy-document file://drill-policy.json
```

- **`kms:*` on `siteproof-app-data`:** the database and its snapshots are
  encrypted with it, and a restore needs a grant on that key. **The key
  policy must allow it too.** Add this statement to the key policy of
  `siteproof-app-data`:

  ```json
  {"Sid":"RestoreDrill","Effect":"Allow",
   "Principal":{"AWS":"arn:aws:iam::<account>:role/siteproof-restore-drill"},
   "Action":["kms:CreateGrant","kms:Decrypt","kms:DescribeKey"],"Resource":"*",
   "Condition":{"StringEquals":{"kms:ViaService":"rds.af-south-1.amazonaws.com"}}}
  ```

  (If the key policy delegates to IAM through the account root statement,
  the IAM policy above is enough.)
- **`secretsmanager:CreateSecret` and `TagResource`:** these are what RDS
  needs from the caller to create the managed secret. If the master secret
  uses a customer key rather than `aws/secretsmanager`, the role also needs
  `kms:GenerateDataKey` and `kms:Decrypt` on that key.
- **Deleting the secret:** the role has no `secretsmanager:DeleteSecret`.
  RDS deletes the secret it manages together with the instance.
- **Reading the secret:** the instance role does that, limited to secrets
  tagged as belonging to `siteproof-restore-*` instances (RUNBOOK step 4,
  `DrillSecrets`).

**Confirm on the first run:** the KMS and Secrets Manager permissions above
follow the AWS documentation for restoring encrypted snapshots and for
managed master passwords. They were not exercised against the account.
Dispatch the drill once by hand. If a step is refused, CloudTrail names
the missing action.

## A real restore

When production itself must come back from a snapshot or a point in time:

1. **Restore to a new instance** (console or `aws rds
   restore-db-instance-to-point-in-time`), with the same subnet group,
   security groups, parameter group and KMS key, and managed master
   password on.
2. **Run `restore-check.sh`** against it, as the drill does (Session
   Manager: `sudo bash /opt/siteproof/restore-check.sh <endpoint>
   <secret arn>`; the endpoint must be named `siteproof-restore-*`, or
   adjust the check's name test).
3. **Start a new sync generation.** Every phone's cursor belongs to the old
   timeline, so they must do a full pass (SYNC D2):
   ```sql
   SELECT sync_new_generation();
   ```
   Run it as the master user. A point-in-time restore keeps the system
   identifier, so the epoch alone wouldn't change.
4. **Point the app at it:**
   - set `DB_HOST` and `DB_MASTER_SECRET_ARN` in SSM;
   - redeploy the current digest (`deploy.sh` sets `siteproof_app`'s
     password and runs `migrate up`).
5. **Phones then push again.** On reset, they push again the records from
   the last 7 days (`docs/api/sync.md`). A record the restore lost is
   re-created; one it kept answers 200.
6. **Check the audit log.** Rows written after the restore point are in
   CloudWatch (`/siteproof/prod/audit`) but not in the database. The
   shipments table says which windows were shipped: compare the newest
   `to_xid` per organisation and table with what CloudWatch holds.
