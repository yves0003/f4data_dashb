import type { DuckDBInstance } from "@duckdb/node-api";

/**
 * Creates an in-memory DuckDB instance, loading DuckDB's native library on first use.
 *
 * The library is large (about 60 MB); loading it when the extension module is required made
 * activation wait for it, and the views showed "no data provider" in the meantime (much longer on
 * Windows while antivirus software scans the file). Only opening or diagnosing a dashboard and
 * snapshotting a DuckDB file need it.
 */
export async function createInMemoryDuckDb(): Promise<DuckDBInstance> {
  const { DuckDBInstance: Instance } = await import("@duckdb/node-api");
  return Instance.create(":memory:");
}
