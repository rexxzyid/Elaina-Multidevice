import Database from 'better-sqlite3';
import fs from 'fs';
import path from 'path';
import { useSqliteAuthState } from 'baileys';

const CREATE_SCHEMA = `
CREATE TABLE IF NOT EXISTS creds (
	key TEXT PRIMARY KEY,
	value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS signal_keys (
	type TEXT NOT NULL,
	id TEXT NOT NULL,
	value TEXT NOT NULL,
	PRIMARY KEY (type, id)
);
CREATE INDEX IF NOT EXISTS signal_keys_type_idx ON signal_keys(type);
`;

const columnsOf = (db, table) => db.prepare(`PRAGMA table_info("${table}")`).all().map((column) => column.name);

function migrateLegacy(db) {
	const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((row) => row.name);
	if (!tables.includes('creds') || !tables.includes('keys')) return;

	const credsColumns = columnsOf(db, 'creds');
	if (!credsColumns.includes('id') || credsColumns.includes('key')) return;

	const credsRow = db.prepare('SELECT data FROM creds WHERE id = 1').get();
	const keyRows = db.prepare('SELECT category, id, data FROM keys').all();

	db.transaction(() => {
		db.exec('ALTER TABLE creds RENAME TO creds_legacy');
		db.exec('ALTER TABLE keys RENAME TO keys_legacy');
		db.exec(CREATE_SCHEMA);

		if (credsRow?.data) {
			db.prepare('INSERT OR REPLACE INTO creds (key, value) VALUES (?, ?)').run('__creds__', credsRow.data);
		}

		const insertKey = db.prepare('INSERT OR REPLACE INTO signal_keys (type, id, value) VALUES (?, ?, ?)');
		for (const row of keyRows) {
			if (row?.data) insertKey.run(row.category, row.id, row.data);
		}

		db.exec('DROP TABLE creds_legacy');
		db.exec('DROP TABLE keys_legacy');
	})();
}

export default async (folder = './sessions') => {
	const dbPath = path.resolve(folder, 'auth.db');
	fs.mkdirSync(path.dirname(dbPath), { recursive: true });

	const db = new Database(dbPath);
	db.pragma('journal_mode = WAL');
	db.pragma('synchronous = NORMAL');

	try {
		migrateLegacy(db);
		const auth = await useSqliteAuthState({ database: db, lockPath: `${dbPath}.lock` });
		return {
			...auth,
			close: async () => {
				await auth.close?.();
				if (db.open) db.close();
			},
		};
	} catch (error) {
		try {
			db.close();
		} catch {}
		throw error;
	}
};
