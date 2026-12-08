// Minimal Monday.com GraphQL client (API v2). Server-only: it carries the API
// token, which never reaches the browser.
//
// MONDAY_API_URL overrides the endpoint (used by the test suite's mock server);
// production leaves it unset.
import type { MondayColumn, MondayItem } from "./mapping";

const DEFAULT_ENDPOINT = "https://api.monday.com/v2";
const PAGE_SIZE = 500;
const TIMEOUT_MS = 20_000;

export class MondayError extends Error {
  constructor(
    message: string,
    readonly status?: number
  ) {
    super(message);
    this.name = "MondayError";
  }
}

const ITEM_FIELDS = `id name state updated_at group { id title } column_values { id type text value }`;

type Fetch = typeof fetch;

export class MondayClient {
  private endpoint: string;
  constructor(
    private token: string,
    private fetchImpl: Fetch = fetch,
    endpoint?: string
  ) {
    this.endpoint = endpoint ?? process.env.MONDAY_API_URL ?? DEFAULT_ENDPOINT;
  }

  async query<T>(query: string, variables: Record<string, unknown> = {}): Promise<T> {
    if (!this.token) throw new MondayError("No Monday API token saved");
    for (let attempt = 0; ; attempt++) {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
      let res: Response;
      try {
        res = await this.fetchImpl(this.endpoint, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: this.token,
          },
          body: JSON.stringify({ query, variables }),
          signal: ctrl.signal,
          cache: "no-store",
        });
      } catch (e) {
        throw new MondayError(
          ctrl.signal.aborted ? "Monday did not answer in time" : `Could not reach Monday: ${String(e)}`
        );
      } finally {
        clearTimeout(timer);
      }

      const text = await res.text();
      let body: {
        data?: T;
        errors?: { message: string; extensions?: { code?: string; retry_in_seconds?: number } }[];
        error_message?: string;
        error_code?: string;
      } = {};
      try {
        body = text ? JSON.parse(text) : {};
      } catch {
        /* non-JSON error page */
      }

      // Rate / complexity limits: wait as told (capped) and retry twice.
      const limited =
        res.status === 429 ||
        body.errors?.some((e) =>
          /complexity|rate|limit/i.test(e.extensions?.code ?? e.message)
        );
      if (limited && attempt < 2) {
        const hinted =
          Number(res.headers.get("retry-after")) ||
          body.errors?.find((e) => e.extensions?.retry_in_seconds)?.extensions
            ?.retry_in_seconds ||
          5;
        await new Promise((r) => setTimeout(r, Math.min(hinted, 20) * 1000));
        continue;
      }

      if (res.status === 401 || res.status === 403)
        throw new MondayError(
          "Monday rejected the API token. Check it's copied in full and still active",
          res.status
        );
      if (body.errors?.length)
        throw new MondayError(body.errors.map((e) => e.message).join("; "), res.status);
      if (body.error_message) throw new MondayError(body.error_message, res.status);
      if (!res.ok) throw new MondayError(`Monday returned HTTP ${res.status}`, res.status);
      if (!body.data) throw new MondayError("Monday returned an empty response", res.status);
      return body.data;
    }
  }

  // The signed-in account, for "Test connection".
  async me(): Promise<{ name: string; account: string }> {
    const d = await this.query<{ me: { name: string; account: { name: string } } }>(
      `query { me { name account { name } } }`
    );
    return { name: d.me.name, account: d.me.account?.name ?? "" };
  }

  // A board's name, columns (with status / dropdown labels) and groups.
  async board(boardId: string): Promise<{
    id: string;
    name: string;
    columns: MondayColumn[];
    groups: { id: string; title: string }[];
  }> {
    type Raw = {
      boards: {
        id: string;
        name: string;
        columns: { id: string; title: string; type: string; settings_str?: string }[];
        groups: { id: string; title: string }[];
      }[];
    };
    let d: Raw;
    try {
      d = await this.query<Raw>(
        `query ($ids: [ID!]) { boards(ids: $ids) { id name columns { id title type settings_str } groups { id title } } }`,
        { ids: [boardId] }
      );
    } catch (e) {
      // settings_str is retired in some API versions; labels are a nicety.
      if (!(e instanceof MondayError) || !/settings_str/i.test(e.message)) throw e;
      d = await this.query<Raw>(
        `query ($ids: [ID!]) { boards(ids: $ids) { id name columns { id title type } groups { id title } } }`,
        { ids: [boardId] }
      );
    }
    const b = d.boards?.[0];
    if (!b) throw new MondayError(`Board ${boardId} not found, or this token can't see it`);
    return {
      id: String(b.id),
      name: b.name,
      groups: b.groups ?? [],
      columns: b.columns.map((c) => ({
        id: c.id,
        title: c.title,
        type: c.type,
        labels: labelsFrom(c.settings_str),
      })),
    };
  }

  // Every active item on a board, following the cursor.
  async allItems(boardId: string): Promise<MondayItem[]> {
    type Page = { cursor: string | null; items: MondayItem[] };
    const first = await this.query<{ boards: { items_page: Page }[] }>(
      `query ($ids: [ID!], $limit: Int!) { boards(ids: $ids) { items_page(limit: $limit) { cursor items { ${ITEM_FIELDS} } } } }`,
      { ids: [boardId], limit: PAGE_SIZE }
    );
    const page = first.boards?.[0]?.items_page;
    if (!page) throw new MondayError(`Board ${boardId} not found, or this token can't see it`);
    const items = [...page.items];
    let cursor = page.cursor;
    // A hard stop well past any real warehouse board, so a server bug can't
    // loop forever.
    for (let i = 0; cursor && i < 100; i++) {
      const next = await this.query<{ next_items_page: Page }>(
        `query ($cursor: String!, $limit: Int!) { next_items_page(cursor: $cursor, limit: $limit) { cursor items { ${ITEM_FIELDS} } } }`,
        { cursor, limit: PAGE_SIZE }
      );
      items.push(...next.next_items_page.items);
      cursor = next.next_items_page.cursor;
    }
    return items;
  }

  // State of specific items ("active" | "archived" | "deleted"); ids Monday no
  // longer returns at all come back as "deleted".
  async itemStates(ids: string[]): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    for (let i = 0; i < ids.length; i += 100) {
      const chunk = ids.slice(i, i + 100);
      const d = await this.query<{ items: { id: string; state: string }[] }>(
        `query ($ids: [ID!]) { items(ids: $ids, limit: 100) { id state } }`,
        { ids: chunk }
      );
      for (const it of d.items ?? []) out.set(String(it.id), it.state);
      for (const id of chunk) if (!out.has(id)) out.set(id, "deleted");
    }
    return out;
  }

  async createItem(
    boardId: string,
    name: string,
    columnValues: Record<string, unknown>,
    groupId?: string
  ): Promise<{ id: string; updated_at: string | null }> {
    const d = await this.query<{ create_item: { id: string; updated_at: string | null } }>(
      `mutation ($board: ID!, $name: String!, $values: JSON, $group: String) {
        create_item(board_id: $board, item_name: $name, column_values: $values, group_id: $group, create_labels_if_missing: true) { id updated_at }
      }`,
      {
        board: boardId,
        name,
        values: JSON.stringify(columnValues),
        group: groupId || null,
      }
    );
    return { id: String(d.create_item.id), updated_at: d.create_item.updated_at };
  }

  async updateItem(
    boardId: string,
    itemId: string,
    columnValues: Record<string, unknown>
  ): Promise<{ id: string; updated_at: string | null }> {
    const d = await this.query<{
      change_multiple_column_values: { id: string; updated_at: string | null };
    }>(
      `mutation ($board: ID!, $item: ID!, $values: JSON!) {
        change_multiple_column_values(board_id: $board, item_id: $item, column_values: $values, create_labels_if_missing: true) { id updated_at }
      }`,
      { board: boardId, item: itemId, values: JSON.stringify(columnValues) }
    );
    return {
      id: String(d.change_multiple_column_values.id),
      updated_at: d.change_multiple_column_values.updated_at,
    };
  }

  // Archive, not delete: an archived item can be restored from Monday's
  // archive for 30 days if a task was removed by mistake.
  async archiveItem(itemId: string): Promise<void> {
    await this.query(`mutation ($item: ID!) { archive_item(item_id: $item) { id } }`, {
      item: itemId,
    });
  }
}

// Status settings_str: {"labels":{"0":"Working on it","1":"Done"}}
// Dropdown settings_str: {"labels":[{"id":1,"name":"A"}]}
function labelsFrom(settings: string | undefined): string[] | undefined {
  if (!settings) return undefined;
  try {
    const s = JSON.parse(settings);
    const l = s?.labels;
    if (Array.isArray(l))
      return l
        .map((x: { name?: string }) => x?.name)
        .filter((x): x is string => typeof x === "string" && !!x);
    if (l && typeof l === "object") return Object.values(l).filter((x): x is string => typeof x === "string" && !!x);
  } catch {
    /* ignore */
  }
  return undefined;
}
