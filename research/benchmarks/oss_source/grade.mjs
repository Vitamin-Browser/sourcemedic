import fs from 'node:fs';
import {grade} from './callable.mjs';
const input=JSON.parse(fs.readFileSync(0,'utf8'));
process.stdout.write(JSON.stringify(grade(input.candidate,input.oracle)));
