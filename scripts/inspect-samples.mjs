import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

export const folder = new URL('../samples/', import.meta.url);

export async function inspectSamples() {
  const entries = JSON.parse(await readFile(new URL('catalog.json', folder), 'utf8'));
  const tables = await Promise.all(entries.map(async name => {
    const rows = JSON.parse(await readFile(new URL(name, folder), 'utf8'));
    if (!Array.isArray(rows)) {
      throw new TypeError(`资料 ${name} 应为 JSON 数组`);
    }
    return { name, rows };
  }));
  return { tables };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const report = await inspectSamples();
  for (const { name, rows } of report.tables) {
    console.log(`${name}    ${rows.length} 条`);
  }
}
