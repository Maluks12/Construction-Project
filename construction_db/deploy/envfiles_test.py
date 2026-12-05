import os
import stat
import tempfile
import unittest

import envfiles

PREFIX = "/siteproof/prod/"


def doc(**values):
    base = {k: "v-" + k.lower() for k in envfiles.REQUIRED}
    base.update(values)
    return {"Parameters": [{"Name": PREFIX + k, "Value": v} for k, v in base.items() if v is not None]}


class EnvFiles(unittest.TestCase):
    def test_files(self):
        out = envfiles.files(envfiles.parse(doc(APP_DB_PASSWORD="p@ss/w:rd%"), PREFIX))
        app, tunnel = out["app.env"], out["tunnel.env"]
        self.assertEqual(tunnel, {"TUNNEL_TOKEN": "v-tunnel_token"})
        for secret in envfiles.NOT_APP:
            self.assertNotIn(secret, app)
        self.assertEqual(app["JWT_SECRET"], "v-jwt_secret")
        self.assertEqual(
            app["DATABASE_URL"],
            "postgres://siteproof_app:p%40ss%2Fw%3Ard%25@v-db_host:5432/v-db_name"
            "?sslmode=verify-full&sslrootcert=/etc/ssl/rds/global-bundle.pem",
        )
        self.assertEqual(envfiles.render({"B": "2", "A": "x$y"}), "A='x$y'\nB='2'\n")

    def test_refusals(self):
        for d, want in [
            (doc(JWT_SECRET=None), "missing parameters: /siteproof/prod/JWT_SECRET"),
            (doc(SMTP_URL="it's"), "/siteproof/prod/SMTP_URL: a value may not hold"),
            (doc(SMTP_URL="a\nb"), "/siteproof/prod/SMTP_URL: a value may not hold"),
            ({"Parameters": [{"Name": PREFIX + "lower", "Value": "x"}]}, "the name must be"),
        ]:
            with self.assertRaises(envfiles.Problem) as e:
                envfiles.parse(d, PREFIX)
            self.assertIn(want, str(e.exception))
            self.assertNotIn("it's", str(e.exception))

    def test_write_is_private(self):
        with tempfile.TemporaryDirectory() as d:
            envfiles.write(d, "app.env", "A='1'\n")
            mode = stat.S_IMODE(os.stat(os.path.join(d, "app.env")).st_mode)
            self.assertEqual(mode, 0o600)
            self.assertEqual(os.listdir(d), ["app.env"])


if __name__ == "__main__":
    unittest.main()
