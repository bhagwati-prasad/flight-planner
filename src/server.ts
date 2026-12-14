import { createApp } from './app.ts';
import { createProviders } from './providers/index.ts';

const providers = createProviders(process.env);
const port = Number(process.env.PORT || 3000);

createApp(providers).listen(port, () => {
  console.log(`Flight planner running on http://localhost:${port}`);
  for (const entry of providers) {
    const state = entry.provider ? 'ready' : `not configured (set ${entry.missing.join(', ')})`;
    console.log(`  ${entry.label.padEnd(8)} ${state}`);
  }
});
