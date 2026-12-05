// Package migrations embeds the SQL migrations, so cmd/migrate applies
// exactly the schema its image was built with (DEPLOY D3).
package migrations

import "embed"

//go:embed *.sql
var FS embed.FS
