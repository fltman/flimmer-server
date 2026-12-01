/**
 * `npm run normalize:urls`: rewrites stored own absolute media addresses to the one stored
 * form, the path (`http://localhost:3001/uploads/a.png` → `/uploads/a.png`).
 *
 * WHY: the server once stored its own files with an origin. Readers take both forms for the
 * same file (lib/own-address.ts), so NOTHING NEEDS THIS TO WORK; it tidies the rows, so that
 * a tool reading the database, or an older client, sees one form.
 *
 * WHAT IT TOUCHES: every text and JSON column of every table in the schema, found by asking
 * the database (not a list that a new column could be missing from), by ONE RULE
 * (lib/own-address.ts, `structuredOwnAddresses`): structure is rewritten, a user's text is not.
 *
 *  - A text column that holds a user's text (by its name, `isUserTextName`: name, description,
 *    content, text, notes, prompt, dialogue, label, title, message, …) is never changed.
 *  - Any other text column: rewritten when the WHOLE value is an own address (url,
 *    thumbnail_url, avatar_url, result_url, result_thumbnail, thumbnail, link, …). A column of
 *    serialized JSON that the server itself writes (`STRUCTURED_TEXT_COLUMNS`) is parsed and
 *    walked like a JSON column.
 *  - A JSON column is walked field by field, at any depth, never a key: a field that holds a
 *    user's text (the same names: a sticky note's `text`, a `prompt`, a `label`, the `text`
 *    nodes of a screenplay document) is never changed; any other string field is rewritten
 *    when the whole value is an own address, and walked when it is serialized JSON.
 *  - An own address in a user's text, or in the middle of any longer text, is LEFT AS WRITTEN
 *    and counted separately, as information ("left as written: N").
 *
 * Only the origin is cut off. "Own" is loopback on any port, the origins the server is
 * configured with (`PUBLIC_URL`, `API_URL`, `UPLOADS_ORIGINS`) and hosts named with
 * `--also-host`; an address on any other host is left as it is and only counted, by host.
 * Base64 columns (a Yjs document) are not text that an address can be found in: untouched.
 *
 * HOW: one transaction; a failure changes nothing. A dry run (the default) writes nothing.
 * Running it again finds nothing left to change. It asks nothing of the network, and it
 * reports counts only, never a stored value.
 */
import { ownHostPatterns, relativeOwnAddresses, structuredOwnAddresses, wholeOwnAddress, isUserTextName, type AddressTally } from '../lib/own-address.js';

/** Text columns that hold JSON the server itself serialises: walked like a JSON column. */
export const STRUCTURED_TEXT_COLUMNS: ReadonlySet<string> = new Set(['workspace_settings.value']);

export interface SqlClient {
  query<T>(sql: string, params?: unknown[]): Promise<{ rows: T[] }>;
}

export interface NormalizeOptions {
  /** Write the changes. Without it: a dry run. */
  apply?: boolean;
  /** More hosts whose `/uploads/` addresses are the server's own (`name` or `name:port`). */
  alsoHosts?: string[];
  /** The configured origins; default: from the environment. */
  origins?: ReadonlySet<string>;
}

export interface NormalizeReport {
  applied: boolean;
  /** The hosts taken as the server's own. */
  hosts: string[];
  /** Per column with something to change: rows and addresses. Sorted by table and column. */
  columns: { table: string; column: string; rows: number; addresses: number }[];
  rows: number;
  addresses: number;
  /**
   * Own addresses in text a user wrote, or in the middle of a longer text: left as written,
   * counted as information. Per column, and in all.
   */
  leftAsWritten: { table: string; column: string; addresses: number }[];
  left: number;
  /** Absolute `/uploads/` addresses on other hosts, left as they are: how many per host. */
  otherHosts: { host: string; addresses: number }[];
}

interface Column { table: string; column: string; kind: 'text' | 'json' | 'jsonb' }

const ident = (name: string) => `"${name.replace(/"/g, '""')}"`;
const CHUNK = 200;

const OTHER = /https?:(?:\\?\/){2}([^/\\\s"'<>?#@]+)(?=\\?\/uploads\\?\/)/gi;

export async function normalizeUrls(client: SqlClient, opts: NormalizeOptions = {}): Promise<NormalizeReport> {
  const hosts = ownHostPatterns(opts.alsoHosts ?? [], opts.origins);
  const report: NormalizeReport = { applied: !!opts.apply, hosts, columns: [], rows: 0, addresses: 0, leftAsWritten: [], left: 0, otherHosts: [] };
  const others = new Map<string, number>();
  const perColumn = new Map<string, { rows: number; addresses: number }>();
  const leftPerColumn = new Map<string, number>();
  /** Absolute `/uploads/` addresses on other hosts in a value, counted by host. */
  const countOthers = (text: string) => {
    for (const match of relativeOwnAddresses(text, hosts).text.matchAll(OTHER)) {
      const host = match[1].toLowerCase();
      others.set(host, (others.get(host) ?? 0) + 1);
    }
  };

  await client.query('begin');
  try {
    const { rows: found } = await client.query<{ table_name: string; column_name: string; data_type: string }>(
      `select c.table_name, c.column_name, c.data_type
         from information_schema.columns c
         join information_schema.tables t on t.table_schema = c.table_schema and t.table_name = c.table_name
        where c.table_schema = current_schema() and t.table_type = 'BASE TABLE'
          and c.data_type in ('text', 'character varying', 'json', 'jsonb')
          and coalesce(c.is_generated, 'NEVER') = 'NEVER'
        order by c.table_name, c.ordinal_position`);
    const tables = new Map<string, Column[]>();
    for (const row of found) {
      const kind = row.data_type === 'json' || row.data_type === 'jsonb' ? row.data_type : 'text';
      if (!tables.has(row.table_name)) tables.set(row.table_name, []);
      tables.get(row.table_name)!.push({ table: row.table_name, column: row.column_name, kind });
    }

    for (const [table, columns] of tables) {
      const where = columns.map((c) => `${ident(c.column)}::text like '%uploads%'`).join(' or ');
      const { rows: ids } = await client.query<{ id: string }>(`select ctid::text as id from ${ident(table)} where ${where}`);
      for (let at = 0; at < ids.length; at += CHUNK) {
        const chunk = ids.slice(at, at + CHUNK).map((r) => r.id);
        const select = columns.map((c, i) => `${ident(c.column)}::text as c${i}`).join(', ');
        const { rows } = await client.query<Record<string, string | null>>(
          `select ctid::text as id, ${select} from ${ident(table)} where ctid::text = any($1::text[])`, [chunk]);
        for (const row of rows) {
          const sets: string[] = [];
          const params: unknown[] = [];
          columns.forEach((c, i) => {
            const before = row[`c${i}`];
            if (typeof before !== 'string' || !before.includes('uploads')) return;
            const key = `${table}\u0000${c.column}`;
            countOthers(before);
            const found: AddressTally = { rewritten: 0, left: 0 };
            let after = before;
            if (c.kind === 'text') {
              if (isUserTextName(c.column)) {
                // A user's text: never changed, whatever it holds.
                found.left += relativeOwnAddresses(before, hosts).count;
              } else if (STRUCTURED_TEXT_COLUMNS.has(`${table}.${c.column}`)) {
                after = structuredOwnAddresses(before, hosts, found);
              } else {
                const whole = wholeOwnAddress(before, hosts);
                if (whole !== null) { after = whole; found.rewritten += 1; } else found.left += relativeOwnAddresses(before, hosts).count;
              }
            } else {
              let parsed: unknown;
              try { parsed = JSON.parse(before); } catch { return; }
              const rewritten = structuredOwnAddresses(parsed, hosts, found);
              if (found.rewritten > 0) after = JSON.stringify(rewritten);
            }
            if (found.left > 0) leftPerColumn.set(key, (leftPerColumn.get(key) ?? 0) + found.left);
            const counted = { n: found.rewritten };
            if (counted.n === 0) return;
            const tally = perColumn.get(key) ?? { rows: 0, addresses: 0 };
            tally.rows += 1; tally.addresses += counted.n;
            perColumn.set(key, tally);
            params.push(after);
            sets.push(`${ident(c.column)} = $${params.length}${c.kind === 'text' ? '' : `::${c.kind}`}`);
          });
          if (sets.length === 0) continue;
          report.rows += 1;
          if (opts.apply) {
            params.push(row.id);
            await client.query(`update ${ident(table)} set ${sets.join(', ')} where ctid = $${params.length}::tid`, params);
          }
        }
      }
    }
    await client.query(opts.apply ? 'commit' : 'rollback');
  } catch (err) {
    await client.query('rollback').catch(() => {});
    throw err;
  }

  for (const [key, tally] of perColumn) {
    const [table, column] = key.split('\u0000');
    report.columns.push({ table, column, ...tally });
    report.addresses += tally.addresses;
  }
  report.columns.sort((a, b) => a.table.localeCompare(b.table) || a.column.localeCompare(b.column));
  for (const [key, addresses] of leftPerColumn) {
    const [table, column] = key.split('\u0000');
    report.leftAsWritten.push({ table, column, addresses });
    report.left += addresses;
  }
  report.leftAsWritten.sort((a, b) => a.table.localeCompare(b.table) || a.column.localeCompare(b.column));
  report.otherHosts = [...others].map(([host, addresses]) => ({ host, addresses })).sort((a, b) => a.host.localeCompare(b.host));
  return report;
}

/** The report as the lines the script prints: counts and host names, never a stored value. */
export function reportLines(report: NormalizeReport): string[] {
  const lines: string[] = [];
  lines.push(`Own hosts: ${report.hosts.join(', ')}`);
  for (const c of report.columns) lines.push(`  ${c.table}.${c.column}: ${c.rows} row(s), ${c.addresses} address(es)`);
  lines.push(report.applied
    ? `Rewrote ${report.addresses} address(es) in ${report.rows} row(s).`
    : `Would rewrite ${report.addresses} address(es) in ${report.rows} row(s). Nothing was written: run again with --apply.`);
  if (report.left > 0) {
    lines.push(`Left as written: ${report.left} (own addresses in text a user wrote, or in the middle of a longer text; a tidy-up does not rewrite a user's text):`);
    for (const l of report.leftAsWritten) lines.push(`  ${l.table}.${l.column}: ${l.addresses}`);
  }
  if (report.otherHosts.length > 0) {
    lines.push('Left as they are (absolute /uploads/ addresses on other hosts):');
    for (const o of report.otherHosts) lines.push(`  ${o.host}: ${o.addresses}`);
    lines.push('If one of these is a former address of this server, name it: --also-host <host[:port]>.');
  }
  return lines;
}
