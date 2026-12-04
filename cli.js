#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import { createClient } from './index.js';

const [command, file, ...extra] = process.argv.slice(2);
const help = 'Usage: sourcemedic health | sourcemedic heal <file.js>\nSet SOURCEMEDIC_URL and optionally SOURCEMEDIC_API_KEY to connect to your service.';
try {
  const client = createClient({ baseUrl: process.env.SOURCEMEDIC_URL, apiKey: process.env.SOURCEMEDIC_API_KEY });
  if (command === '--help') console.log(help);
  else if (command === 'health' && !file) console.log(JSON.stringify(await client.health()));
  else if (command === 'heal' && file && !extra.length)
    console.log(JSON.stringify(await client.heal({ code: await readFile(file, 'utf8'), filename: file })));
  else throw new Error(help);
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
