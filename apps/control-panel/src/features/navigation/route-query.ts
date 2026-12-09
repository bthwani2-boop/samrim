import { useMemo } from "react";
import { useSearchParams } from "react-router";

export type RouteQueryRecord = Readonly<Record<string, string | string[] | undefined>>;

export function useRouteQuery(): RouteQueryRecord {
  const [searchParams] = useSearchParams();
  const key = searchParams.toString();
  return useMemo(() => {
    const parsed = new URLSearchParams(key);
    const query: Record<string, string | string[] | undefined> = {};
    for (const name of new Set(parsed.keys())) {
      const all = parsed.getAll(name);
      query[name] = all.length > 1 ? all : all[0];
    }
    return query;
  }, [key]);
}
