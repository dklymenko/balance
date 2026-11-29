import type { BaseSQLiteDatabase } from "drizzle-orm/sqlite-core";
import type { ExtractTablesWithRelations } from "drizzle-orm";
import type { SQLiteTransaction } from "drizzle-orm/sqlite-core";
import type * as schema from "./schema.js";

// Both device drivers are synchronous drizzle databases — expo-sqlite on the
// phone, better-sqlite3 under Electron and in the Vitest harness. The client
// is written against this common base type so the exact same code runs
// everywhere.
type Schema = typeof schema;

export type DB = BaseSQLiteDatabase<"sync", unknown, Schema>;

export type Tx = SQLiteTransaction<"sync", unknown, Schema, ExtractTablesWithRelations<Schema>>;

export type DbExecutor = Pick<DB, "select" | "update" | "insert" | "delete" | "run" | "all" | "get">;
