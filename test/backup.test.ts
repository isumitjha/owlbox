import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { BackupError, backup, inspect, restore, takeLease } from "../src/backup.ts";
import { Db } from "../src/db.ts";

describe("backups", () => {
    it("copy a running database, refuse to overwrite, and restore while no server runs", () => {
        const dir = mkdtempSync(join(tmpdir(), "owlbox-backup-"));
        const path = join(dir, "owlbox.db");
        const db = new Db(path);
        db.run("INSERT INTO accounts (name, created_at) VALUES ('Acme', 1)");
        const file = join(dir, "copy.db");
        expect(backup(db, file).bytes).toBeGreaterThan(0);
        expect(() => backup(db, file)).toThrow(BackupError);
        expect(inspect(file)).toMatchObject({ accounts: 1, tickets: 0 });
        db.run("INSERT INTO accounts (name, created_at) VALUES ('Beta', 2)");
        expect(takeLease(db, "server-1", Date.now())).toBe(true);
        expect(() => restore(path, file, Date.now(), (p) => new Db(p))).toThrow("stop it first");
        db.run("DELETE FROM lease");
        db.close();
        const r = restore(path, file, Date.now(), (p) => new Db(p));
        expect(r.saved).toMatch(/before-restore/);
        const back = new Db(path);
        expect(back.all("SELECT name FROM accounts")).toEqual([{ name: "Acme" }]);
        back.close();
    });

    it("gain the holidays column when opened, keeping their accounts", () => {
        const dir = mkdtempSync(join(tmpdir(), "owlbox-backup-"));
        const path = join(dir, "owlbox.db");
        const old = new DatabaseSync(path);
        old.exec(`CREATE TABLE accounts (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE COLLATE NOCASE,
            first_response_minutes INTEGER, resolution_minutes INTEGER, hours TEXT, created_at INTEGER NOT NULL);
            INSERT INTO accounts (name, hours, created_at) VALUES ('Acme', 'Mon-Fri 09:00-17:00 UTC', 1);`);
        old.close();
        const db = new Db(path);
        expect(db.all("SELECT name, hours, holidays FROM accounts")).toEqual([
            { name: "Acme", hours: "Mon-Fri 09:00-17:00 UTC", holidays: null },
        ]);
        db.close();
        new Db(path).close();
    });

    it("recognise files that are not owlbox databases", () => {
        const dir = mkdtempSync(join(tmpdir(), "owlbox-backup-"));
        writeFileSync(join(dir, "junk.db"), "not sqlite");
        expect(() => inspect(join(dir, "junk.db"))).toThrow(BackupError);
        expect(() => inspect(join(dir, "missing.db"))).toThrow("does not exist");
    });
});
