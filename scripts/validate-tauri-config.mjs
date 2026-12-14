#!/usr/bin/env node
// Validates apps/desktop/src-tauri/tauri.conf.json against the published Tauri 2 schema.
// The schema is vendored in config/tauri.schema.json so this check works offline.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import Ajv from 'ajv';

const schemaUrl = new URL('../config/tauri.schema.json', import.meta.url);
const configUrl = new URL('../apps/desktop/src-tauri/tauri.conf.json', import.meta.url);
const schema = JSON.parse(readFileSync(schemaUrl, 'utf8'));
const config = JSON.parse(readFileSync(configUrl, 'utf8'));

const ajv = new Ajv({
  strict: false,
  allErrors: true,
  unicodeRegExp: false,
  formats: {
    uri: true,
    uuid: true,
    double: true,
    int32: true,
    int64: true,
    uint8: true,
    uint32: true,
  },
});
const validate = ajv.compile(schema);

if (!validate(config)) {
  console.error(`Invalid Tauri config: ${fileURLToPath(configUrl)}`);
  console.error(JSON.stringify(validate.errors, null, 2));
  process.exit(1);
}

console.log(`Valid Tauri config: ${fileURLToPath(configUrl)}`);
