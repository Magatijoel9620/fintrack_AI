"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { getPaginationWindow } from "@/lib/list-pagination.mjs";

/**
 * Client-side pagination for collections already loaded by a workspace listener.
 * It bounds rendered rows while keeping the full collection available to
 * accounting/reporting calculations. It is not a replacement for Firestore
 * cursor pagination on datasets that can safely be queried independently.
 */
export function usePaginatedList<T>(items: readonly T[], initialPageSize = 10) {
  const [page, setPageState] = useState(1);
  const [pageSize, setPageSizeState] = useState(initialPageSize);
  const window = getPaginationWindow(items.length, page, pageSize);
  const { page: currentPage, pageCount, startIndex, endIndex } = window;
  const pageItems = useMemo(
    () => items.slice(startIndex, endIndex),
    [items, startIndex, endIndex],
  );

  useEffect(() => {
    if (page !== currentPage) setPageState(currentPage);
  }, [page, currentPage]);

  const setPage = useCallback((nextPage: number) => {
    setPageState(Math.max(1, Math.floor(nextPage)));
  }, []);

  const setPageSize = useCallback((nextSize: number) => {
    const safeSize = [10, 25, 50, 100].includes(nextSize) ? nextSize : initialPageSize;
    setPageSizeState(safeSize);
    setPageState(1);
  }, [initialPageSize]);

  const resetPage = useCallback(() => setPageState(1), []);

  return {
    pageItems,
    page: currentPage,
    pageCount,
    pageSize,
    totalItems: items.length,
    startIndex,
    endIndex,
    setPage,
    setPageSize,
    resetPage,
  };
}
