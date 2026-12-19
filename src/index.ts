import 'dotenv/config';
import { loadConfig } from './config.js';

function main(): void {
  const config = loadConfig();
  void config;
  console.log('night-crew ready');
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main();
}
