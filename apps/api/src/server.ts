async function main(): Promise<void> {
  // Imported dynamically so a startup validation failure (for example an insecure
  // production AUTH_SECRET) is reported cleanly instead of as a module-load crash.
  const { start } = await import('./app.js');
  await start();
}

main().catch((err) => {
  // Never print the configuration values themselves: the message is written to be
  // safe to log and contains no secret material.
  console.error('Failed to start CatalogOS API:', err instanceof Error ? err.message : err);
  process.exit(1);
});
