const PAGE_SIZES = [10, 25, 50, 100];

/**
 * Pure pagination window shared by client-side list screens.
 * The full source collection remains untouched for financial calculations.
 */
export function getPaginationWindow(totalItems, requestedPage = 1, requestedPageSize = 10) {
  const total = Number.isFinite(Number(totalItems)) ? Math.max(0, Math.floor(Number(totalItems))) : 0;
  const pageSize = PAGE_SIZES.includes(Number(requestedPageSize)) ? Number(requestedPageSize) : 10;
  const pageCount = Math.max(1, Math.ceil(total / pageSize));
  const normalizedPage = Number.isFinite(Number(requestedPage))
    ? Math.min(pageCount, Math.max(1, Math.floor(Number(requestedPage))))
    : 1;
  const startIndex = total === 0 ? 0 : (normalizedPage - 1) * pageSize;
  const endIndex = Math.min(startIndex + pageSize, total);

  return {
    page: normalizedPage,
    pageSize,
    pageCount,
    totalItems: total,
    startIndex,
    endIndex,
  };
}

export function paginateItems(items, requestedPage = 1, requestedPageSize = 10) {
  const window = getPaginationWindow(items.length, requestedPage, requestedPageSize);
  return { ...window, items: items.slice(window.startIndex, window.endIndex) };
}
