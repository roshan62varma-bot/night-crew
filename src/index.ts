import 'dotenv/config';
import { pathToFileURL } from 'node:url';
import { loadConfig } from './config.js';

function main(): void {
  const config = loadConfig();
  void config;
  console.log('night-crew ready');
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main();
}
