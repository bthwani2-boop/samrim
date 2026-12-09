import { useMemo } from "react";
import { useSearchParams } from "react-router";

export type RouteQueryRecord = Readonly<Record<string, string | string[] | undefined>>;

export function searchParamsToRouteQuery(searchParams: URLSearchParams): RouteQueryRecord {
  const query: Record<string, string | string[] | undefined> = Object.create(null);
  for (const name of new Set(searchParams.keys())) {
    const all = searchParams.getAll(name);
    query[name] = all.length > 1 ? all : all[0];
  }
  return Object.freeze(query);
}

export function useRouteQuery(): RouteQueryRecord {
  const [searchParams] = useSearchParams();
  const key = searchParams.toString();
  return useMemo(() => searchParamsToRouteQuery(new URLSearchParams(key)), [key]);
}
