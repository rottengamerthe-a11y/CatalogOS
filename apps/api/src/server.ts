import { start } from './app.js';

start().catch((err) => {
  console.error('Failed to start CatalogOS API:', err);
  process.exit(1);
});
