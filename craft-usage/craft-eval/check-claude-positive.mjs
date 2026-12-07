#!/usr/bin/env node
import fs from 'node:fs';
const r = JSON.parse(fs.readFileSync('outputs/result.json', 'utf8'));
process.exit(r.summary?.claudeRequests > 0 ? 0 : 1);
