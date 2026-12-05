const Database = require("better-sqlite3");

const sqlite = new Database("./database.sqlite");

// ================= USERS =================

sqlite.prepare(`
CREATE TABLE IF NOT EXISTS users (
    user_id TEXT PRIMARY KEY,
    status TEXT DEFAULT 'off',
    shift_start INTEGER DEFAULT NULL
)
`).run();

// ================= KEY VALUE =================

sqlite.prepare(`
CREATE TABLE IF NOT EXISTS kv (
    id TEXT PRIMARY KEY,
    value TEXT
)
`).run();

// ================= STATS =================

sqlite.prepare(`
CREATE TABLE IF NOT EXISTS stats (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id TEXT,
    type TEXT,
    period TEXT,
    minutes INTEGER DEFAULT 0
)
`).run();

// ================= DB WRAPPER =================

const db = {

    async get(key) {

        const row = sqlite
            .prepare(`
                SELECT value
                FROM kv
                WHERE id = ?
            `)
            .get(key);

        if (!row) return null;

        try {

            return JSON.parse(row.value);
        }

        catch {

            return row.value;
        }
    },

    async set(key, value) {

        sqlite.prepare(`
            INSERT OR REPLACE INTO kv
            (id, value)
            VALUES (?, ?)
        `).run(
            key,
            JSON.stringify(value)
        );
    },

    async delete(key) {

        sqlite.prepare(`
            DELETE FROM kv
            WHERE id = ?
        `).run(key);
    },

    async all() {

        const rows = sqlite
            .prepare(`
                SELECT *
                FROM kv
            `)
            .all();

        return rows.map(r => ({

            id: r.id,

            value: (() => {

                try {

                    return JSON.parse(r.value);
                }

                catch {

                    return r.value;
                }

            })()
        }));
    },

    sqlite
};

module.exports = db;