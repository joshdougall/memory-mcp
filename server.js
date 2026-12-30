// memory-mcp server.js
// Valkey-backed shared agent memory MCP server

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import { createServer } from 'node:http';
import { isIPv6 } from 'node:net';
import { timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import Redis from 'ioredis';
import { indexEntry, indexedBody } from './semantic/index.js';
import { getChunks, deleteChunks } from './semantic/chunkstore.js';
import { embedQuery } from './semantic/embedder.js';
import { bestChunk, keywordScore, blend } from './semantic/rank.js';
import {
  Registry,
  Gauge,
  Counter,
  Histogram,
  collectDefaultMetrics,
} from 'prom-client';

// ============================================================================
// CONFIGURATION
// ============================================================================

const VERSION = JSON.parse(
  readFileSync(new URL('./package.json', import.meta.url), 'utf8')
).version;

const PORT = parseInt(process.env.PORT || '8000', 10);
const VALKEY_URL = process.env.VALKEY_URL || 'redis://valkey:6379';
const AUTH_TOKEN = process.env.AUTH_TOKEN || '';
const MAX_ENTRIES_WARN = parseInt(process.env.MAX_ENTRIES_WARN || '1000', 10);
const MAX_VERSIONS_PER_ENTRY = parseInt(process.env.MAX_VERSIONS_PER_ENTRY || '20', 10);
const MAX_BODY_BYTES = parseInt(process.env.MAX_BODY_BYTES || String(1024 * 1024), 10);
const OPERATION_ID_TTL_SECONDS = parseInt(process.env.OPERATION_ID_TTL_SECONDS || String(7 * 24 * 60 * 60), 10);

if (AUTH_TOKEN) {
  console.log('[memory-mcp] auth: bearer token required');
} else {
  console.log('[memory-mcp] auth: disabled (set AUTH_TOKEN to enable)');
}

// ============================================================================
// REDIS / VALKEY CLIENT
// ============================================================================

const redis = new Redis(VALKEY_URL, {
  lazyConnect: false,
  retryStrategy: (times) => Math.min(times * 100, 3000),
});

redis.on('error', (err) => console.error('[redis] error:', err.message));
redis.on('connect', () => console.log('[redis] connected to', maskUrl(VALKEY_URL)));

// ============================================================================
// HELPERS
// ============================================================================

function maskUrl(url) {
  try {
    const u = new URL(url);
    if (u.password) u.password = '***';
    return u.toString();
  } catch {
    return url;
  }
}

// ============================================================================
// PROMETHEUS METRICS
// ============================================================================

const registry = new Registry();
collectDefaultMetrics({ register: registry, prefix: 'memory_mcp_process_' });

const metricEntriesTotal = new Gauge({
  name: 'memory_entries_total',
  help: 'Total number of memory entries in Valkey',
  registers: [registry],
});

const metricSearchDuration = new Histogram({
  name: 'memory_search_duration_seconds',
  help: 'Latency of memory_search operations',
  buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1.0],
  registers: [registry],
});

const metricSearchTotal = new Counter({
  name: 'memory_search_total',
  help: 'Total number of memory_search calls',
  registers: [registry],
});

const metricSearchEmptyTotal = new Counter({
  name: 'memory_search_empty_total',
  help: 'Number of memory_search calls that returned 0 results',
  registers: [registry],
});

const metricWriteTotal = new Counter({
  name: 'memory_write_total',
  help: 'Total number of memory write operations (create + update)',
  registers: [registry],
});

const metricConflictTotal = new Counter({
  name: 'memory_conflict_total',
  help: 'Total number of memory_set calls rejected by an if_version mismatch',
  registers: [registry],
});

const metricHitsZeroCount = new Gauge({
  name: 'memory_hits_zero_count',
  help: 'Number of memory entries with 0 hits (bloat indicator)',
  registers: [registry],
});

async function refreshGauges() {
  try {
    const keys = await scanKeys('mem:*');
    metricEntriesTotal.set(keys.length);

    let zeroHits = 0;
    for (const key of keys) {
      const hits = await redis.hget(key, 'hits');
      if (!hits || parseInt(hits, 10) === 0) zeroHits++;
    }
    metricHitsZeroCount.set(zeroHits);
  } catch (err) {
    console.error('[metrics] gauge refresh error:', err.message);
  }
}

setInterval(refreshGauges, 60_000);

// ============================================================================
// AUTH MIDDLEWARE
// ============================================================================

// The SDK compares complete Host and Origin strings, including ports. Here
// clients can choose any port, but the name must match exactly. Check raw
// names so URL normalization cannot turn an alias into a loopback address.
const extraHosts = (process.env.ALLOWED_HOSTS || '').toLowerCase().split(',').map(s => s.trim()).filter(Boolean)
  .map(name => (isIPv6(name) ? `[${name}]` : name)); // Host and Origin headers put IPv6 in brackets
const allowedHosts = new Set(['localhost', '127.0.0.1', '[::1]', ...extraHosts]);
const restrictHost = !AUTH_TOKEN || extraHosts.length > 0;

function validName(name) {
  return /^[a-z0-9._-]+$/i.test(name)
    || (name.startsWith('[') && name.endsWith(']') && isIPv6(name.slice(1, -1)));
}

if (!extraHosts.every(validName)) {
  throw new Error('ALLOWED_HOSTS expects comma-separated names or IP addresses without ports');
}

function allowedAuthority(value) {
  const match = /^(\[[^\]]+\]|[^:]+)(?::([0-9]{1,5}))?$/.exec(value);
  return !!match && (!match[2] || Number(match[2]) <= 65535) && allowedHosts.has(match[1].toLowerCase());
}

function checkRequestHeaders(req, res) {
  const { host, origin } = req.headersDistinct;
  // Token-authenticated clients may already use a proxy name. Keep that
  // working without an explicit list, but always validate a browser Origin.
  const hostOK = host?.length === 1 && (!restrictHost || allowedAuthority(host[0]));
  const originOK = !origin || (origin.length === 1 && /^https?:\/\//i.test(origin[0])
    && allowedAuthority(origin[0].slice(origin[0].indexOf('//') + 2)));
  if (hostOK && originOK) return true;
  res.writeHead(403, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: 'Forbidden' }));
  return false;
}

function checkAuth(req, res) {
  if (!AUTH_TOKEN) return true;
  const expected = Buffer.from(`Bearer ${AUTH_TOKEN}`);
  const provided = Buffer.from(req.headers['authorization'] || '');
  if (provided.length === expected.length && timingSafeEqual(provided, expected)) return true;
  res.writeHead(401, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: 'Unauthorized' }));
  return false;
}

// ============================================================================
// HELPERS
// ============================================================================

function nowIso() {
  return new Date().toISOString().slice(0, 10);
}

async function scanKeys(pattern) {
  const keys = [];
  let cursor = '0';
  do {
    const [next, batch] = await redis.scan(cursor, 'MATCH', pattern, 'COUNT', 100);
    cursor = next;
    keys.push(...batch);
  } while (cursor !== '0');
  return keys;
}

async function entryCountWarning() {
  const totalKeys = await scanKeys('mem:*');
  return totalKeys.length > MAX_ENTRIES_WARN
    ? `Entry count (${totalKeys.length}) exceeds soft cap of ${MAX_ENTRIES_WARN}. Consider running memory_prune_candidates.`
    : null;
}

function entryToObject(raw) {
  return {
    title: raw.title || '',
    body: raw.body || '',
    type: raw.type || '',
    tags: raw.tags ? raw.tags.split(',').filter(Boolean) : [],
    source: raw.source || '',
    project: raw.project || '',
    created: raw.created || '',
    updated: raw.updated || '',
    hits: parseInt(raw.hits || '0', 10),
    ttl: raw.ttl || '',
  };
}

// ============================================================================
// LUA: ATOMIC WRITE PATH
// ============================================================================

// A pipeline batches round trips but is not atomic, and a compare-and-set needs
// to read the revision and conditionally abort in the same breath. EVAL is
// atomic in Valkey, so the replay check, the revision check and the write either
// all happen or none do. Every mutation (set, rollback, delete) goes through
// one of these scripts; nothing outside them touches indexes or history.
//
// Index set names are derived inside the scripts rather than passed as keys.
// This server already assumes a single (non-cluster) Valkey: memory_search
// SINTERs across tag: keys that would hash to different slots.

// Shared by every mutating script, so index maintenance and the snapshot wire
// format exist in exactly one place.
const LUA_COMMON = `
local function splitCsv(csv)
  local out = {}
  for item in string.gmatch(csv or '', '([^,]+)') do out[#out + 1] = item end
  return out
end

-- Encode a CSV tag list as a JSON array. Built by hand because cjson encodes
-- an empty Lua table as {} rather than [].
local function encodeTags(csv)
  local parts = {}
  for _, t in ipairs(splitCsv(csv)) do parts[#parts + 1] = cjson.encode(t) end
  return '[' .. table.concat(parts, ',') .. ']'
end

local function remIndexes(memKey, mtype, project, tagsCsv)
  if mtype and mtype ~= '' then redis.call('SREM', 'type:' .. mtype, memKey) end
  redis.call('SREM', 'project:' .. (project or ''), memKey)
  for _, t in ipairs(splitCsv(tagsCsv)) do redis.call('SREM', 'tag:' .. t, memKey) end
end

local function addIndexes(memKey, mtype, project, tagsCsv)
  if mtype ~= '' then redis.call('SADD', 'type:' .. mtype, memKey) end
  redis.call('SADD', 'project:' .. project, memKey)
  for _, t in ipairs(splitCsv(tagsCsv)) do redis.call('SADD', 'tag:' .. t, memKey) end
end

local function pushSnapshot(verKey, maxVersions, title, body, mtype, tagsJson, source, project, now, operation, rev)
  redis.call('LPUSH', verKey, string.format(
    '{"title":%s,"body":%s,"type":%s,"tags":%s,"source":%s,"project":%s,"updated":%s,"operation":%s,"rev":%d}',
    cjson.encode(title), cjson.encode(body), cjson.encode(mtype), tagsJson,
    cjson.encode(source), cjson.encode(project), cjson.encode(now), cjson.encode(operation), rev))
  redis.call('LTRIM', verKey, 0, maxVersions - 1)
end
`;

// KEYS: 1 mem:<id>  2 memver:<id>  3 memrev:<id>  4 memop:<operation_id> ('' when unused)
// ARGV: 1 id  2 title  3 body  4 type  5 tagsCsv  6 tagsJson  7 source
//       8 project  9 now  10 ttl ('KEEP' leaves the current expiry untouched)
//       11 maxVersions  12 ifVersion  13 hasOp  14 opTtl
//       15 opOverride ('' derives created/modified; rollback passes its label)
const MEMORY_SET_LUA = `
local memKey, verKey, revKey, opKey = KEYS[1], KEYS[2], KEYS[3], KEYS[4]

local id          = ARGV[1]
local title       = ARGV[2]
local body        = ARGV[3]
local mtype       = ARGV[4]
local tagsCsv     = ARGV[5]
local tagsJson    = ARGV[6]
local source      = ARGV[7]
local project     = ARGV[8]
local now         = ARGV[9]
local ttl         = ARGV[10]
local maxVersions = tonumber(ARGV[11])
local ifVersion   = ARGV[12]
local hasOp       = ARGV[13] == '1'
local opTtl       = tonumber(ARGV[14])
local opOverride  = ARGV[15]

-- 1. Replay: an already recorded operation_id returns its outcome and writes
--    nothing. A record for a DIFFERENT id is a client bug (a reused key), and
--    silently replaying it would drop this write, so it is rejected instead.
if hasOp then
  local rec = redis.call('HMGET', opKey, 'memory_id', 'revision', 'action')
  if rec[1] then
    if rec[1] ~= id then
      return cjson.encode({ status = 'op_mismatch', recorded_id = rec[1] })
    end
    return cjson.encode({
      status = 'replayed',
      id = rec[1],
      revision = tonumber(rec[2]),
      operation = rec[3],
    })
  end
end

-- 2. Compare-and-set. A missing counter reads as 0, so if_version 0 means
--    "create if absent", and also upgrades a legacy entry that predates this field.
local currentRev = tonumber(redis.call('GET', revKey) or '0')
if ifVersion ~= '' and currentRev ~= tonumber(ifVersion) then
  return cjson.encode({
    status = 'conflict',
    id = id,
    current_revision = currentRev,
    expected_version = tonumber(ifVersion),
  })
end

-- 3. Apply.
local flat = redis.call('HGETALL', memKey)
local prev = {}
for i = 1, #flat, 2 do prev[flat[i]] = flat[i + 1] end
local isNew = prev.title == nil
local operation = opOverride ~= '' and opOverride or (isNew and 'created' or 'modified')

if not isNew then
  remIndexes(memKey, prev.type, prev.project, prev.tags)
end

local newRev = redis.call('INCR', revKey)

-- 'KEEP' (rollback) records whatever ttl the live entry already had.
local ttlField = ttl
if ttl == 'KEEP' then ttlField = prev.ttl or '' end

redis.call('HSET', memKey,
  'title', title,
  'body', body,
  'type', mtype,
  'source', source,
  'project', project,
  'updated', now,
  'hits', isNew and '0' or (prev.hits or '0'),
  'ttl', ttlField,
  'tags', tagsCsv,
  'created', isNew and now or (prev.created or now))

addIndexes(memKey, mtype, project, tagsCsv)

-- tagsJson arrives pre-encoded from the caller: cjson encodes an empty Lua table
-- as {} rather than [], which would corrupt the tags array in history.
pushSnapshot(verKey, maxVersions, title, body, mtype, tagsJson, source, project, now, operation, newRev)

-- The revision counter and history share the entry's lifetime: all three keys
-- expire together, so a naturally expired id starts over as a clean slate.
-- Applied after the snapshot push so a brand-new verKey exists to receive a
-- TTL. 'KEEP' touches nothing: the lifetime follows the live entry's expiry.
if ttl == 'KEEP' then
  -- rollback: leave the current expiry, if any, in place
elseif ttl ~= '' then
  redis.call('EXPIRE', memKey, tonumber(ttl))
  redis.call('EXPIRE', verKey, tonumber(ttl))
  redis.call('EXPIRE', revKey, tonumber(ttl))
else
  redis.call('PERSIST', memKey)
  redis.call('PERSIST', verKey)
  redis.call('PERSIST', revKey)
end

if hasOp then
  redis.call('HSET', opKey, 'memory_id', id, 'revision', newRev, 'action', operation)
  redis.call('EXPIRE', opKey, opTtl)
end

return cjson.encode({ status = 'ok', id = id, revision = newRev, operation = operation })
`;

// KEYS: 1 mem:<id>  2 memver:<id>  3 memrev:<id>
// ARGV: 1 now  2 maxVersions
const MEMORY_DELETE_LUA = `
local memKey, verKey, revKey = KEYS[1], KEYS[2], KEYS[3]

local now         = ARGV[1]
local maxVersions = tonumber(ARGV[2])

local flat = redis.call('HGETALL', memKey)
local prev = {}
for i = 1, #flat, 2 do prev[flat[i]] = flat[i + 1] end
if prev.title == nil then
  return cjson.encode({ status = 'not_found' })
end

-- The counter is a separate key, so it survives the DEL below. That is what
-- stops a stale if_version from matching a later re-created entry.
local newRev = redis.call('INCR', revKey)

pushSnapshot(verKey, maxVersions, prev.title, prev.body or '', prev.type or '',
  encodeTags(prev.tags), prev.source or 'unknown', prev.project or '', now, 'deleted', newRev)

-- Deletion is explicit: the tombstone and the ABA counter outlive any TTL the
-- entry carried.
redis.call('PERSIST', verKey)
redis.call('PERSIST', revKey)

remIndexes(memKey, prev.type, prev.project, prev.tags)
redis.call('DEL', memKey)

return cjson.encode({ status = 'ok', revision = newRev })
`;

// memory_get is a read, but it counts hits, so it mutates and needs the same
// atomicity as the write paths. Splitting the existence check from the increment
// let HINCRBY land after a delete or a TTL expiry, and HINCRBY creates a missing
// key: the result was a mem:<id> hash holding only hits, with no title and no
// TTL. Because existence is defined by the title field everywhere else, such a
// key is invisible to memory_get, memory_list, memory_delete and
// prune_candidates, while the mem:* scan still counts it toward
// memory_entries_total and the soft-cap warning. Nothing in the API could remove
// it. One EVAL closes the window by construction.
//
// KEYS: 1 mem:<id>  2 memrev:<id>
const MEMORY_GET_LUA = `
local memKey, revKey = KEYS[1], KEYS[2]

local flat = redis.call('HGETALL', memKey)
local entry = {}
for i = 1, #flat, 2 do entry[flat[i]] = flat[i + 1] end

if entry.title == nil then
  return cjson.encode({ status = 'not_found' })
end

-- Report what HINCRBY returned rather than the value read above. Two concurrent
-- readers both see the same starting count, so synthesising read + 1 makes both
-- report the same number while the stored counter advances by two.
local hits = redis.call('HINCRBY', memKey, 'hits', 1)
local revision = tonumber(redis.call('GET', revKey) or '0')

return cjson.encode({ status = 'ok', entry = entry, hits = hits, revision = revision })
`;

redis.defineCommand('memorySetAtomic', { numberOfKeys: 4, lua: LUA_COMMON + MEMORY_SET_LUA });
redis.defineCommand('memoryDeleteAtomic', { numberOfKeys: 3, lua: LUA_COMMON + MEMORY_DELETE_LUA });
redis.defineCommand('memoryGetAtomic', { numberOfKeys: 2, lua: MEMORY_GET_LUA });

// ============================================================================
// MCP SERVER
// ============================================================================

function buildMcpServer() {
  const server = new McpServer({
    name: 'memory-mcp',
    version: VERSION,
  });

  server.tool(
    'memory_search',
    'Search memories by tag intersection, type, or project, optionally ranked by a query. Tag, type and project are filters. The query is not a filter: it scores entries by meaning and by keyword, and results come back most relevant first. With no query, entries are sorted by hits desc then updated desc. A ranked result carries an excerpt plus chunkRange {start, end, source}; source names the field the offsets index into, so excerpt always equals result[source].slice(start, end).',
    {
      tags: z.array(z.string()).optional().describe('Tag names to intersect (all must match)'),
      type: z.string().optional().describe('Filter by memory type (pattern, decision, reference, feedback, incident, project, entity, state)'),
      project: z.string().optional().describe('Filter by project name (empty string for cross-project)'),
      query: z.string().optional().describe('Natural language query. Ranks entries by semantic similarity blended with a keyword match against title and body. Omit to list without ranking.'),
      limit: z.number().int().positive().optional().default(20).describe('Maximum results to return'),
    },
    async ({ tags, type, project, query, limit }) => {
      const end = metricSearchDuration.startTimer();
      metricSearchTotal.inc();

      try {
        let candidateKeys = null;

        if (tags && tags.length > 0) {
          const tagKeys = tags.map((t) => `tag:${t}`);
          if (tagKeys.length === 1) {
            const members = await redis.smembers(tagKeys[0]);
            candidateKeys = new Set(members);
          } else {
            const members = await redis.sinter(...tagKeys);
            candidateKeys = new Set(members);
          }
        }

        if (type) {
          const typeMembers = await redis.smembers(`type:${type}`);
          const typeSet = new Set(typeMembers);
          candidateKeys === null
            ? (candidateKeys = typeSet)
            : candidateKeys.forEach((k) => { if (!typeSet.has(k)) candidateKeys.delete(k); });
        }

        if (project !== undefined && project !== null) {
          const projMembers = await redis.smembers(`project:${project}`);
          const projSet = new Set(projMembers);
          candidateKeys === null
            ? (candidateKeys = projSet)
            : candidateKeys.forEach((k) => { if (!projSet.has(k)) candidateKeys.delete(k); });
        }

        if (candidateKeys === null) {
          const allKeys = await scanKeys('mem:*');
          candidateKeys = new Set(allKeys);
        }

        // The query is embedded once, not per candidate. A failure here is a
        // worse answer, not a failed one: scoring falls back to keywords alone
        // and the response says so.
        let queryVector = null;
        let degraded = null;
        if (query) {
          try {
            queryVector = await embedQuery(query);
          } catch (err) {
            degraded = `semantic search unavailable: ${err.message}`;
          }
        }

        const results = [];
        for (const key of candidateKeys) {
          const raw = await redis.hgetall(key);
          if (!raw || !raw.title) continue;
          const id = key.replace(/^mem:/, '');
          const entry = { id, ...entryToObject(raw) };

          if (!query) { results.push(entry); continue; }

          const textScore = keywordScore(query, raw.title, raw.body, id);
          let vectorScore = 0;
          let best = null;
          if (queryVector) {
            // An entry with no stored chunks (written before this feature, or
            // still waiting on the backfill) simply scores zero here rather
            // than erroring.
            best = bestChunk(queryVector, await getChunks(redis, id));
            if (best) vectorScore = best.score;
          }
          if (textScore === 0 && vectorScore <= 0) continue;

          entry.textScore = Number(textScore.toFixed(4));
          entry.vectorScore = Number(vectorScore.toFixed(4));
          entry.score = Number(blend(vectorScore, textScore).toFixed(4));
          if (best) {
            // chunkRange indexes into the string that was chunked, which is
            // the body with any managed backlink block stripped out, not the
            // raw body returned above. Translating the offsets back into raw
            // coordinates is not possible in general: a chunk spanning the
            // removed block is text from both sides joined together, so no
            // offset pair into the raw body slices to it. Name the field the
            // offsets belong to instead, and carry that field when it is not
            // `body`, so a caller can always check
            // `entry[entry.chunkRange.source].slice(start, end) === excerpt`
            // without guessing. Only entries that actually carry a managed
            // block pay for the extra copy.
            const indexed = indexedBody(entry.body);
            const source = indexed === entry.body ? 'body' : 'indexedBody';
            entry.excerpt = best.chunk.text;
            if (source === 'indexedBody') entry.indexedBody = indexed;
            entry.chunkRange = { start: best.chunk.start, end: best.chunk.end, source };
          }
          results.push(entry);
        }

        if (query) {
          // Relevance replaces the hits sort whenever there is something to be
          // relevant to. With no query the old ordering is untouched.
          results.sort((a, b) => b.score - a.score);
        } else {
          results.sort((a, b) => {
            if (b.hits !== a.hits) return b.hits - a.hits;
            return (b.updated || '').localeCompare(a.updated || '');
          });
        }

        const limited = results.slice(0, limit || 20);
        if (limited.length === 0) metricSearchEmptyTotal.inc();

        const payload = { count: limited.length, results: limited };
        if (degraded) payload.degraded = degraded;

        return {
          content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
        };
      } finally {
        end();
      }
    }
  );

  server.tool(
    'memory_get',
    'Retrieve a single memory entry by ID. Increments the hit counter.',
    { id: z.string().describe('Memory entry ID (without mem: prefix)') },
    async ({ id }) => {
      const result = JSON.parse(await redis.memoryGetAtomic(`mem:${id}`, `memrev:${id}`));
      if (result.status === 'not_found') {
        return { content: [{ type: 'text', text: JSON.stringify({ error: `Not found: ${id}` }) }] };
      }
      const entry = entryToObject(result.entry);
      // The script's HINCRBY result, not read + 1.
      entry.hits = result.hits;
      return { content: [{ type: 'text', text: JSON.stringify({ id, ...entry, revision: result.revision }, null, 2) }] };
    }
  );

  server.tool(
    'memory_set',
    'Create or update a memory entry. Creates a version snapshot on every applied write. Pass if_version for a compare-and-set against the revision from memory_get, and operation_id to make a retry idempotent.',
    {
      id: z.string().describe('Unique memory ID (slug-style, e.g. ansible-vault-pattern)'),
      title: z.string().describe('Short descriptive title'),
      body: z.string().describe('Full memory content'),
      type: z.string().describe('Memory type: pattern, decision, reference, feedback, incident, project, entity, state'),
      tags: z.array(
        z.string()
          .min(1, 'tags must not be empty strings')
          .refine((t) => !t.includes(','), { message: 'tags must not contain commas' })
      ).describe('Tags for indexing and retrieval. Tags must be non-empty and must not contain commas.'),
      source: z.string().optional().default('unknown').describe('Who created/updated this entry'),
      project: z.string().optional().default('').describe('Project scope (empty = cross-project)'),
      ttl: z.number().int().positive().optional().describe('Seconds until expiry (omit for permanent)'),
      if_version: z.number().int().min(0).optional().describe('Compare-and-set: apply only if the current revision equals this. 0 means create-if-absent. Omit for an unconditional write.'),
      operation_id: z.string().min(1).max(200).optional().describe(`Idempotency key. Replaying a recorded id returns the original result and writes nothing. Retained for ${OPERATION_ID_TTL_SECONDS} seconds.`),
    },
    async ({ id, title, body, type, tags, source, project, ttl, if_version, operation_id }) => {
      const result = JSON.parse(await redis.memorySetAtomic(
        `mem:${id}`,
        `memver:${id}`,
        `memrev:${id}`,
        operation_id ? `memop:${operation_id}` : '',
        id,
        title,
        body,
        type,
        tags.join(','),
        JSON.stringify(tags),
        source || 'unknown',
        project || '',
        nowIso(),
        ttl ? String(ttl) : '',
        String(MAX_VERSIONS_PER_ENTRY),
        if_version === undefined ? '' : String(if_version),
        operation_id ? '1' : '0',
        String(OPERATION_ID_TTL_SECONDS),
        ''
      ));

      if (result.status === 'conflict') {
        metricConflictTotal.inc();
        return { content: [{ type: 'text', text: JSON.stringify({ ok: false, error: 'conflict', id, current_revision: result.current_revision, expected_version: result.expected_version }, null, 2) }] };
      }

      if (result.status === 'op_mismatch') {
        return { content: [{ type: 'text', text: JSON.stringify({ ok: false, error: 'operation_id_mismatch', id, recorded_id: result.recorded_id }, null, 2) }] };
      }

      if (result.status === 'replayed') {
        const warning = await entryCountWarning();
        return { content: [{ type: 'text', text: JSON.stringify({ ok: true, id: result.id, operation: result.operation, revision: result.revision, replayed: true, warning }, null, 2) }] };
      }

      metricWriteTotal.inc();

      // Indexing is best effort and deliberately after the write. indexEntry
      // already swallows an embedder failure and marks the entry dirty for the
      // backfill; this catch covers the rest, chiefly a Valkey failure inside
      // putChunks. A stored memory must never be lost to a search-side problem.
      try {
        await indexEntry(redis, id, { title, body, ttl });
      } catch (err) {
        console.error(`[semantic] index failed for ${id}:`, err.message);
      }

      const warning = await entryCountWarning();

      return { content: [{ type: 'text', text: JSON.stringify({ ok: true, id, operation: result.operation, revision: result.revision, warning }, null, 2) }] };
    }
  );

  server.tool(
    'memory_list',
    'List memory entries with optional filters. Sorted by hits or last updated.',
    {
      type: z.string().optional().describe('Filter by memory type'),
      project: z.string().optional().describe('Filter by project'),
      sort: z.enum(['hits', 'updated']).optional().default('hits').describe('Sort order'),
      limit: z.number().int().positive().optional().default(50).describe('Maximum results'),
    },
    async ({ type, project, sort, limit }) => {
      let candidateKeys = null;

      if (type) {
        candidateKeys = new Set(await redis.smembers(`type:${type}`));
      }

      if (project !== undefined && project !== null) {
        const projSet = new Set(await redis.smembers(`project:${project}`));
        candidateKeys === null
          ? (candidateKeys = projSet)
          : candidateKeys.forEach((k) => { if (!projSet.has(k)) candidateKeys.delete(k); });
      }

      if (candidateKeys === null) {
        candidateKeys = new Set(await scanKeys('mem:*'));
      }

      const results = [];
      for (const key of candidateKeys) {
        const raw = await redis.hgetall(key);
        if (!raw || !raw.title) continue;
        const id = key.replace(/^mem:/, '');
        results.push({ id, ...entryToObject(raw) });
      }

      results.sort((a, b) => {
        if (sort === 'updated') return (b.updated || '').localeCompare(a.updated || '');
        if (b.hits !== a.hits) return b.hits - a.hits;
        return (b.updated || '').localeCompare(a.updated || '');
      });

      return { content: [{ type: 'text', text: JSON.stringify({ count: results.slice(0, limit || 50).length, results: results.slice(0, limit || 50) }, null, 2) }] };
    }
  );

  server.tool(
    'memory_delete',
    'Delete a memory entry. Writes a tombstone version, removes from all indexes.',
    { id: z.string().describe('Memory entry ID to delete') },
    async ({ id }) => {
      const result = JSON.parse(await redis.memoryDeleteAtomic(
        `mem:${id}`,
        `memver:${id}`,
        `memrev:${id}`,
        nowIso(),
        String(MAX_VERSIONS_PER_ENTRY)
      ));
      if (result.status === 'not_found') {
        return { content: [{ type: 'text', text: JSON.stringify({ error: `Not found: ${id}` }) }] };
      }

      // Chunks outlive the entry otherwise. Search cannot reach them, since
      // candidates come from the entry keys and the indexes, so this is a
      // storage leak rather than a wrong answer, but it is unbounded.
      try {
        await deleteChunks(redis, id);
      } catch (err) {
        console.error(`[semantic] chunk cleanup failed for ${id}:`, err.message);
      }

      return { content: [{ type: 'text', text: JSON.stringify({ ok: true, id, operation: 'deleted', revision: result.revision }, null, 2) }] };
    }
  );

  server.tool(
    'memory_history',
    'Retrieve version history for a memory entry. Returns versions newest-first.',
    {
      id: z.string().describe('Memory entry ID'),
      limit: z.number().int().positive().optional().default(10).describe('Number of versions to return'),
    },
    async ({ id, limit }) => {
      const raw = await redis.lrange(`memver:${id}`, 0, (limit || 10) - 1);
      const versions = raw.map((v, i) => {
        try { return { index: i, ...JSON.parse(v) }; }
        catch { return { index: i, raw: v }; }
      });
      return { content: [{ type: 'text', text: JSON.stringify({ id, count: versions.length, versions }, null, 2) }] };
    }
  );

  server.tool(
    'memory_rollback',
    'Restore a memory entry to a previous version. The rollback itself is recorded as a new version.',
    {
      id: z.string().describe('Memory entry ID to roll back'),
      version_index: z.number().int().min(0).describe('Index from memory_history (0 = most recent)'),
    },
    async ({ id, version_index }) => {
      const raw = await redis.lindex(`memver:${id}`, version_index);
      if (!raw) {
        return { content: [{ type: 'text', text: JSON.stringify({ error: `Version ${version_index} not found for ${id}` }) }] };
      }

      let version;
      try { version = JSON.parse(raw); }
      catch { return { content: [{ type: 'text', text: JSON.stringify({ error: 'Could not parse version snapshot' }) }] }; }

      // Snapshots are immutable, so reading here and writing below is safe: the
      // write itself goes through the same atomic script as memory_set, with
      // 'KEEP' leaving whatever expiry the live entry has untouched.
      const tags = Array.isArray(version.tags) ? version.tags : [];
      const operation = `rollback_to_${version_index}`;
      const result = JSON.parse(await redis.memorySetAtomic(
        `mem:${id}`,
        `memver:${id}`,
        `memrev:${id}`,
        '',
        id,
        version.title || '',
        version.body || '',
        version.type || '',
        tags.join(','),
        JSON.stringify(tags),
        version.source || 'unknown',
        version.project || '',
        nowIso(),
        'KEEP',
        String(MAX_VERSIONS_PER_ENTRY),
        '',
        '0',
        String(OPERATION_ID_TTL_SECONDS),
        operation
      ));
      metricWriteTotal.inc();

      // A rollback rewrites the body, so the chunks describe text the entry no
      // longer has until it is re-indexed. Inline rather than markDirty: a
      // dirty flag leaves a window in which search quotes an excerpt that is
      // gone from the entry. Best effort, like memory_set, so an index failure
      // cannot undo a rollback that already landed. 'KEEP' left whatever
      // expiry the live entry had, so the ttl is read back rather than assumed.
      //
      // Read the REMAINING seconds, not the `ttl` field, which records the
      // configured lifetime and stopped counting the moment it was written.
      // The backfill already uses remaining, and it is the safe side: chunks
      // that die with the entry rather than outliving it.
      try {
        const liveTtl = await redis.ttl(`mem:${id}`);
        await indexEntry(redis, id, {
          title: version.title || '',
          body: version.body || '',
          ttl: liveTtl > 0 ? liveTtl : undefined,
        });
      } catch (err) {
        console.error(`[semantic] index failed for ${id} after rollback:`, err.message);
      }

      return { content: [{ type: 'text', text: JSON.stringify({ ok: true, id, operation, restored_from: version.updated || 'unknown', revision: result.revision }, null, 2) }] };
    }
  );

  server.tool(
    'memory_prune_candidates',
    'List memory entries with 0 hits that have not been updated within the threshold. For human review only, does not delete anything.',
    { days: z.number().int().positive().optional().default(30).describe('Entries not updated in this many days are candidates') },
    async ({ days }) => {
      const cutoff = new Date(Date.now() - (days || 30) * 86400000).toISOString().slice(0, 10);
      const keys = await scanKeys('mem:*');
      const candidates = [];

      for (const key of keys) {
        const raw = await redis.hgetall(key);
        if (!raw || !raw.title) continue;
        if (parseInt(raw.hits || '0', 10) !== 0) continue;
        if ((raw.updated || '') >= cutoff) continue;
        candidates.push({ id: key.replace(/^mem:/, ''), ...entryToObject(raw) });
      }

      candidates.sort((a, b) => (a.updated || '').localeCompare(b.updated || ''));

      return {
        content: [{
          type: 'text',
          text: JSON.stringify({ count: candidates.length, threshold_days: days || 30, cutoff_date: cutoff, candidates }, null, 2),
        }],
      };
    }
  );

  return server;
}

// ============================================================================
// HTTP SERVER
// ============================================================================

const httpServer = createServer(async (req, res) => {
  if (req.method === 'GET' && req.url === '/metrics') {
    try {
      const metrics = await registry.metrics();
      res.writeHead(200, { 'Content-Type': registry.contentType });
      res.end(metrics);
    } catch (err) {
      res.writeHead(500);
      res.end(err.message);
    }
    return;
  }

  if (req.method === 'GET' && req.url === '/health') {
    try {
      await redis.ping();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    } catch (err) {
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'Valkey unavailable' }));
    }
    return;
  }

  if (req.method === 'POST' && req.url === '/mcp') {
    if (!checkRequestHeaders(req, res) || !checkAuth(req, res)) return;

    let body = '';
    let bodySize = 0;
    let tooLarge = false;
    req.on('data', (chunk) => {
      bodySize += chunk.length;
      if (bodySize > MAX_BODY_BYTES) { tooLarge = true; return; }
      body += chunk;
    });
    req.on('end', async () => {
      if (tooLarge) {
        res.writeHead(413, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32600, message: 'Request too large' }, id: null }));
        return;
      }
      let parsed;
      try {
        parsed = JSON.parse(body);
      } catch {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32700, message: 'Parse error' }, id: null }));
        return;
      }

      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      const mcpServer = buildMcpServer();
      await mcpServer.connect(transport);
      res.on('close', () => {
        transport.close();
        mcpServer.close();
      });

      try {
        await transport.handleRequest(req, res, parsed);
      } catch (err) {
        console.error('[mcp] request error:', err.message);
        if (!res.headersSent) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal error' }, id: null }));
        }
      }
    });
    return;
  }

  res.writeHead(404);
  res.end();
});

function shutdown(signal) {
  console.log(`[memory-mcp] ${signal} received, shutting down`);
  httpServer.close(() => {
    redis
      .quit()
      .catch(() => {})
      .finally(() => process.exit(0));
  });
  // Hard deadline in case a connection refuses to drain
  setTimeout(() => process.exit(1), 10_000).unref();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

httpServer.listen(PORT, '0.0.0.0', () => {
  console.log(`[memory-mcp] listening on port ${PORT}`);
  console.log(`[memory-mcp] MCP endpoint:  POST http://0.0.0.0:${PORT}/mcp`);
  console.log(`[memory-mcp] Health:        GET  http://0.0.0.0:${PORT}/health`);
  console.log(`[memory-mcp] Metrics:       GET  http://0.0.0.0:${PORT}/metrics`);
  console.log(`[memory-mcp] Valkey:        ${maskUrl(VALKEY_URL)}`);
  refreshGauges();
});
