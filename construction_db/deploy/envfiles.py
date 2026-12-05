"""Writes the containers' env files from SSM Parameter Store (DEPLOY D5).

Reads `aws ssm get-parameters-by-path --output json` on stdin and writes,
each 0600 and replaced atomically:
  app.env     the API, worker and migrate: every app parameter, plus
              DATABASE_URL for siteproof_app (built from APP_DB_PASSWORD,
              DB_HOST and DB_NAME);
  tunnel.env  cloudflared: TUNNEL_TOKEN only.

Never prints a value: errors name the parameter only.

Usage: envfiles.py <prefix, e.g. /siteproof/prod/> <directory>
"""

import json
import os
import re
import sys
import tempfile
import urllib.parse

REQUIRED = [
    "APP_DB_PASSWORD", "DB_HOST", "DB_MASTER_SECRET_ARN", "DB_NAME", "EVIDENCE_LOCK_MODE",
    "GHCR_TOKEN", "GHCR_USER", "JWT_SECRET", "S3_BUCKET", "S3_EXPORT_BUCKET", "SMTP_URL", "TUNNEL_TOKEN",
]
# Read by deploy.sh itself, or cloudflared's: never in the app's environment.
NOT_APP = {"DB_MASTER_SECRET_ARN", "GHCR_TOKEN", "GHCR_USER", "TUNNEL_TOKEN"}
KEY = re.compile(r"^[A-Z][A-Z0-9_]*$")


class Problem(Exception):
    pass


def parse(doc, prefix):
    out = {}
    for p in doc.get("Parameters", []):
        name = p["Name"]
        if not name.startswith(prefix):
            continue
        key = name[len(prefix):]
        if not KEY.match(key):
            raise Problem(f"parameter {name}: the name must be A-Z, 0-9 and _")
        value = p["Value"]
        # Single-quoted in the env file: taken literally by Compose.
        if "'" in value or "\n" in value or "\r" in value:
            raise Problem(f"parameter {name}: a value may not hold a quote or a newline")
        out[key] = value
    missing = [k for k in REQUIRED if k not in out]
    if missing:
        raise Problem("missing parameters: " + ", ".join(prefix + k for k in missing))
    return out


def files(params):
    app = {k: v for k, v in params.items() if k not in NOT_APP}
    password = urllib.parse.quote(params["APP_DB_PASSWORD"], safe="")
    app["DATABASE_URL"] = (
        f"postgres://siteproof_app:{password}@{params['DB_HOST']}:5432/{params['DB_NAME']}"
        "?sslmode=verify-full&sslrootcert=/etc/ssl/rds/global-bundle.pem"
    )
    return {"app.env": app, "tunnel.env": {"TUNNEL_TOKEN": params["TUNNEL_TOKEN"]}}


def render(env):
    return "".join(f"{k}='{env[k]}'\n" for k in sorted(env))


def write(directory, name, text):
    fd, tmp = tempfile.mkstemp(dir=directory, prefix="." + name)
    try:
        os.fchmod(fd, 0o600)
        with os.fdopen(fd, "w") as f:
            f.write(text)
        os.replace(tmp, os.path.join(directory, name))
    except BaseException:
        if os.path.exists(tmp):
            os.unlink(tmp)
        raise


def main():
    prefix, directory = sys.argv[1], sys.argv[2]
    try:
        params = parse(json.load(sys.stdin), prefix)
    except Problem as e:
        print(f"envfiles: {e}", file=sys.stderr)
        sys.exit(1)
    for name, env in files(params).items():
        write(directory, name, render(env))


if __name__ == "__main__":
    main()
