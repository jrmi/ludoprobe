/**
 * On-disk cache of LLM responses keyed by the request body: re-running a seed replays it for free.
 */
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export async function cached(dir, body, compute) {
  if (!dir) return { value: await compute(), hit: false };
  const key = createHash('sha256').update(JSON.stringify(body)).digest('hex');
  const file = join(dir, `${key}.json`);
  try {
    return { value: JSON.parse(await readFile(file, 'utf8')), hit: true };
  } catch {
    const value = await compute();
    await mkdir(dir, { recursive: true });
    await writeFile(file, JSON.stringify(value));
    return { value, hit: false };
  }
}
