// npm run db:migrate: brings the database (DB_PATH, default data/flight-planner.db) up to date.
// The app also does this when it starts.

import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DEFAULT_DB_PATH, migrate } from './database.ts';

const path = process.env.DB_PATH || DEFAULT_DB_PATH;
mkdirSync(dirname(path), { recursive: true });
const db = new DatabaseSync(path);
const applied = migrate(db);
db.close();
console.log(applied.length ? `Applied to ${path}: ${applied.join(', ')}` : `${path} is up to date`);
