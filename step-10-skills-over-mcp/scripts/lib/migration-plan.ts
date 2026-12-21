// Decides which migration files still need to run. Pure logic with no
// database or file access, so the tests can check every case directly
// (test/migration-plan.test.ts), and both the CLI and the test setup use it.

export interface MigrationFile {
  name: string; // e.g. "0001_staging_flat_sales.sql"
  checksum: string; // sha-256 of the file's contents
}

export interface AppliedMigration {
  name: string;
  checksum: string;
}

// Files are applied in name order, so names start with a 4-digit number.
const NAME_PATTERN = /^\d{4}_[a-z0-9_]+\.sql$/;

export function planMigrations(files: MigrationFile[], applied: AppliedMigration[]): MigrationFile[] {
  for (const file of files) {
    if (!NAME_PATTERN.test(file.name)) {
      throw new Error(`Migration "${file.name}" must be named like 0001_short_name.sql`);
    }
  }

  const appliedByName = new Map(applied.map((m) => [m.name, m.checksum]));
  const pending: MigrationFile[] = [];

  for (const file of [...files].sort((a, b) => a.name.localeCompare(b.name))) {
    const appliedChecksum = appliedByName.get(file.name);

    // Already ran on this database: skip it. Running it again would fail on
    // CREATE TABLE, or worse, load the same rows twice.
    if (appliedChecksum === file.checksum) continue;

    // Ran before, but the file has been edited since. The database doesn't
    // have the new version, and re-running a changed file is unsafe, so stop
    // and make a person decide: write a NEW migration for the change instead.
    if (appliedChecksum !== undefined) {
      throw new Error(
        `Migration ${file.name} was changed after it ran. Put the change in a new migration file instead.`,
      );
    }

    pending.push(file);
  }

  // A migration the database ran but that no longer exists as a file means
  // someone deleted history; the schema and the files no longer match.
  const fileNames = new Set(files.map((f) => f.name));
  const missing = applied.filter((m) => !fileNames.has(m.name)).map((m) => m.name);
  if (missing.length > 0) {
    throw new Error(`These migrations ran on this database but their files are gone: ${missing.join(", ")}`);
  }

  return pending;
}
