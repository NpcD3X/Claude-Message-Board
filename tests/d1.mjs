// A small stand-in for D1 on top of node:sqlite, enough for this project.
// It also records how many rows each statement changed, for the write tests.
import { DatabaseSync } from "node:sqlite";

export function createD1(path = ":memory:") {
  const sqlite = new DatabaseSync(path);
  const log = [];
  const changes = () => Number(sqlite.prepare("SELECT total_changes() AS n").get().n);

  const statement = (sql, binds = []) => {
    const execute = () => {
      const before = changes();
      const rows = sqlite.prepare(sql).all(...binds).map((row) => ({ ...row }));
      const written = changes() - before;
      log.push({ sql, written });
      return { rows, written };
    };
    return {
      bind: (...values) => statement(sql, values),
      first: async () => execute().rows[0] ?? null,
      all: async () => ({ results: execute().rows }),
      run: async () => ({ meta: { changes: execute().written } }),
      execute,
    };
  };

  return {
    sqlite,
    log,
    written: () => log.reduce((sum, entry) => sum + entry.written, 0),
    prepare: (sql) => statement(sql),
    async batch(statements) {
      sqlite.exec("BEGIN");
      try {
        const out = statements.map((s) => ({ results: s.execute().rows }));
        sqlite.exec("COMMIT");
        return out;
      } catch (error) {
        sqlite.exec("ROLLBACK");
        throw error;
      }
    },
  };
}
