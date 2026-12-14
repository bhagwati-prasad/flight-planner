import { createApp } from './app.ts';
import { BookingHistory } from './db/booking-history.ts';
import { DEFAULT_DB_PATH, openDatabase } from './db/database.ts';
import { createProviders } from './providers/index.ts';

const providers = createProviders(process.env);
const port = Number(process.env.PORT || 3000);

const dbPath = process.env.DB_PATH || DEFAULT_DB_PATH;
const history = new BookingHistory(openDatabase(dbPath));

createApp(providers, { history }).listen(port, () => {
  console.log(`Flight planner running on http://localhost:${port}`);
  console.log(`  Bookings recorded in ${dbPath}`);
  for (const entry of providers) {
    const state = entry.provider ? 'ready' : `not configured (set ${entry.missing.join(', ')})`;
    console.log(`  ${entry.label.padEnd(8)} ${state}`);
  }
});
