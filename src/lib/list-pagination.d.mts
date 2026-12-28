export type PaginationWindow = {
  page: number;
  pageSize: number;
  pageCount: number;
  totalItems: number;
  startIndex: number;
  endIndex: number;
};
export function getPaginationWindow(totalItems: number, requestedPage?: number, requestedPageSize?: number): PaginationWindow;
export function paginateItems<T>(items: readonly T[], requestedPage?: number, requestedPageSize?: number): PaginationWindow & { items: T[] };
