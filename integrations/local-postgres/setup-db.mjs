// Apply schema.sql to DATABASE_URL, substituting __DIM__ with EMBEDDING_DIM.
// Single source of truth for the embedding dimension → DB column, guard, and
// provider outputDimensionality all agree.
//
//   npm run setup-db
//
// Safe to re-run when the dim is unchanged. If you CHANGE EMBEDDING_DIM you must
// recreate the column (it is fixed-size): `dropdb openbrain && createdb openbrain`
// (or DROP TABLE thoughts) before re-running.
import "dotenv/config";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import pg from "pg";

const dir = dirname(fileURLToPath(import.meta.url));
const DIM = Number(process.env.EMBEDDING_DIM || 3072);
if (!Number.isInteger(DIM) || DIM < 1 || DIM > 4000) {
  console.error(`EMBEDDING_DIM must be 1..4000 (halfvec HNSW limit). Got: ${process.env.EMBEDDING_DIM}`);
  process.exit(1);
}

const tmpl = await readFile(join(dir, "schema.sql"), "utf8");
const sql = tmpl.replaceAll("__DIM__", String(DIM));

const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
await client.connect();
try {
  await client.query(sql);
  const { rows } = await client.query(
    `SELECT atttypmod AS dim FROM pg_attribute
     WHERE attrelid = 'thoughts'::regclass AND attname = 'embedding'`
  );
  console.log(`✅ schema applied — thoughts.embedding = halfvec(${rows[0]?.dim}) (EMBEDDING_DIM=${DIM})`);
} finally {
  await client.end();
}
