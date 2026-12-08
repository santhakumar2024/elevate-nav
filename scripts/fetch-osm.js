import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const DATA_DIR = path.join(ROOT_DIR, 'data');

const OVERPASS_ENDPOINTS = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
  'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
];

const DATASETS = [
  {
    name: 'highline',
    bbox: '40.7380,-74.0110,40.7580,-73.9980',
    outFile: path.join(DATA_DIR, 'highline.json'),
  },
  {
    name: 'brooklyn_bridge',
    bbox: '40.6980,-74.0090,40.7150,-73.9880',
    outFile: path.join(DATA_DIR, 'brooklyn_bridge.json'),
  },
];

const RETRY_DELAYS_MS = [2000, 5000, 10000];
const REQUEST_TIMEOUT_MS = 65000;
const INTER_DATASET_DELAY_MS = 1500;
const RETRYABLE_STATUSES = new Set([429, 502, 503, 504]);

function buildOverpassQuery(bbox) {
  return `[out:json][timeout:60];
(
  way["highway"~"footway|path|pedestrian|steps|cycleway|residential|secondary|tertiary|primary|unclassified|service|living_street"](${bbox});
  node["highway"="elevator"](${bbox});
);
(._;>;);
out body;`;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function validateOverpassJson(json, datasetName) {
  if (!json || typeof json !== 'object' || !Array.isArray(json.elements)) {
    throw new Error(`Invalid Overpass payload for ${datasetName}: missing elements array`);
  }
  let wayCount = 0;
  let nodeCount = 0;
  for (const el of json.elements) {
    if (el?.type === 'way') wayCount += 1;
    else if (el?.type === 'node') nodeCount += 1;
  }
  if (wayCount === 0 || nodeCount === 0) {
    throw new Error(
      `Incomplete Overpass payload for ${datasetName}: ways=${wayCount}, nodes=${nodeCount}`
    );
  }
  return { wayCount, nodeCount };
}

async function fetchFromEndpoint(endpoint, query, datasetName) {
  let lastError = null;

  for (let attempt = 0; attempt < RETRY_DELAYS_MS.length; attempt += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'User-Agent': 'jaunt-elevation-router/1.0',
        },
        body: `data=${encodeURIComponent(query)}`,
        signal: controller.signal,
      });

      if (!response.ok) {
        const bodySnippet = await response.text().catch(() => '');
        const err = new Error(
          `HTTP ${response.status} from ${endpoint} (${datasetName}): ${bodySnippet.slice(0, 200)}`
        );
        if (RETRYABLE_STATUSES.has(response.status) && attempt < RETRY_DELAYS_MS.length - 1) {
          lastError = err;
          const delay = RETRY_DELAYS_MS[attempt];
          console.warn(`[${datasetName}] Retryable status ${response.status} on ${endpoint}, waiting ${delay}ms...`);
          await sleep(delay);
          continue;
        }
        throw err;
      }

      const json = await response.json();
      const counts = validateOverpassJson(json, datasetName);
      return { json, counts };
    } catch (err) {
      const causeMsg = err?.cause?.code || err?.cause?.message;
      const fullMsg = causeMsg ? `${err.message} (${causeMsg})` : err.message;
      lastError = new Error(fullMsg);
      const isAbort = err?.name === 'AbortError';
      const isNetwork = err instanceof TypeError || isAbort;
      if (attempt < RETRY_DELAYS_MS.length - 1 && (isNetwork || /HTTP (429|502|503|504)/.test(err.message))) {
        const delay = RETRY_DELAYS_MS[attempt];
        console.warn(
          `[${datasetName}] Attempt ${attempt + 1} failed on ${endpoint} (${fullMsg}), retrying in ${delay}ms...`
        );
        await sleep(delay);
        continue;
      }
      throw lastError;
    } finally {
      clearTimeout(timer);
    }
  }

  throw lastError ?? new Error(`Failed fetching ${datasetName} from ${endpoint}`);
}

async function fetchDatasetWithMirrors(dataset) {
  const query = buildOverpassQuery(dataset.bbox);
  const errors = [];

  for (const endpoint of OVERPASS_ENDPOINTS) {
    try {
      console.log(`[${dataset.name}] Fetching bbox (${dataset.bbox}) from ${endpoint}...`);
      const { json, counts } = await fetchFromEndpoint(endpoint, query, dataset.name);
      await writeFile(dataset.outFile, `${JSON.stringify(json, null, 2)}\n`, 'utf8');
      console.log(
        `[${dataset.name}] Saved ${dataset.outFile} (ways=${counts.wayCount}, nodes=${counts.nodeCount}, totalElements=${json.elements.length})`
      );
      return counts;
    } catch (err) {
      console.warn(`[${dataset.name}] Endpoint ${endpoint} failed: ${err.message}`);
      errors.push(`${endpoint}: ${err.message}`);
    }
  }

  throw new Error(`All Overpass endpoints failed for ${dataset.name}:\n  - ${errors.join('\n  - ')}`);
}

async function main() {
  await mkdir(DATA_DIR, { recursive: true });

  for (let i = 0; i < DATASETS.length; i += 1) {
    if (i > 0) {
      await sleep(INTER_DATASET_DELAY_MS);
    }
    await fetchDatasetWithMirrors(DATASETS[i]);
  }

  console.log('All OSM datasets fetched and validated successfully.');
}

main().catch((err) => {
  console.error(err.stack || err.message || String(err));
  process.exit(1);
});
