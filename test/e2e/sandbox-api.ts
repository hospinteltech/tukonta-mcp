import { appendFileSync } from "node:fs";

const baseUrl = "https://api-sandbox.tukonta.com/v1";
export type Collection = "customers" | "providers" | "invoices" | "expenses" | "incomes";
type Query = Record<string, string | number | boolean>;

export class SandboxHttpError extends Error {
  constructor(readonly status: number, method: string, path: string) {
    super(`Sandbox: ${method} ${path.split("/")[1]} вернул HTTP ${status}.`);
  }
}

export function sandboxApi(key: string, requestLog: string) {
  async function request(method: "GET" | "DELETE", path: string, query: Query = {}) {
    const url = new URL(baseUrl + path);
    for (const [name, value] of Object.entries(query)) url.searchParams.set(name, String(value));
    appendFileSync(requestLog, method === "GET" ? "request\n" : "write\n");
    let response: Response;
    try {
      response = await fetch(url, {
        method, headers: { "X-API-KEY": key, Accept: "application/json" },
        redirect: "error", signal: AbortSignal.timeout(12_000),
      });
    } catch {
      throw new Error("Sandbox недоступна: нет связи с api-sandbox.tukonta.com");
    }
    const remaining = response.headers.get("ratelimit-remaining");
    const reset = response.headers.get("ratelimit-reset");
    if (remaining !== null && reset !== null && /^\d+$/.test(remaining) && /^\d{1,3}$/.test(reset)) {
      appendFileSync(requestLog, `quota=${remaining}:${Date.now() + Number(reset) * 1000}\n`);
    }
    if (!response.ok || method === "DELETE") {
      await response.body?.cancel();
      if (!response.ok) throw new SandboxHttpError(response.status, method, path);
    }
    return response;
  }

  async function get<T>(path: string, query?: Query): Promise<T> {
    const response = await request("GET", path, query);
    try {
      return await response.json() as T;
    } catch {
      throw new Error(`Sandbox: не удалось прочитать JSON для ${path.split("/")[1]}.`);
    }
  }

  async function list<T extends { id: string | number }>(collection: Collection, query: Query = {}) {
    const result: T[] = [];
    let hasMore: boolean;
    do {
      const page = await get<{ data: T[]; pagination: { hasMore: boolean } }>(
        `/${collection}/`, { ...query, limit: 100, offset: result.length },
      );
      result.push(...page.data);
      hasMore = page.pagination.hasMore;
    } while (hasMore);
    return result;
  }

  const detailPath = (collection: Collection, id: string) => `/${collection}/${encodeURIComponent(id)}`;
  return {
    get,
    list,
    detail<T>(collection: Collection, id: string) {
      return get<T>(detailPath(collection, id));
    },
    async status(collection: Collection, id: string) {
      try {
        const response = await request("GET", detailPath(collection, id));
        await response.body?.cancel();
        return response.status;
      } catch (error) {
        if (error instanceof SandboxHttpError && error.status === 404) return 404;
        throw error;
      }
    },
    async delete(collection: Collection, id: string) {
      await request("DELETE", detailPath(collection, id));
    },
  };
}

export type SandboxApi = ReturnType<typeof sandboxApi>;
