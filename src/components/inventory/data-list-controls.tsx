"use client";

import type { ReactNode } from "react";
import { Search, ChevronLeft, ChevronRight, ChevronsLeft, ChevronsRight, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

export function DataListToolbar({
  value,
  onChange,
  placeholder = "Search records…",
  resultCount,
  resultLabel = "records",
  filters,
}: {
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  resultCount: number;
  resultLabel?: string;
  filters?: ReactNode;
}) {
  return (
    <div role="search" aria-label={`Search and filter ${resultLabel}`} className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
      <div className="flex min-w-0 flex-1 flex-col gap-2 sm:flex-row sm:items-center">
        <div className="relative min-w-0 flex-1 sm:max-w-md">
          <Search aria-hidden="true" className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            type="search"
            value={value}
            onChange={(event) => onChange(event.target.value)}
            placeholder={placeholder}
            aria-label={placeholder}
            className="h-11 pl-9 pr-9"
          />
          {value && (
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="absolute right-0.5 top-0.5 h-10 w-10"
              onClick={() => onChange("")}
              aria-label="Clear search"
            >
              <X aria-hidden="true" className="h-4 w-4" />
            </Button>
          )}
        </div>
        {filters}
      </div>
      <p className="shrink-0 text-sm text-muted-foreground" role="status" aria-live="polite">
        {resultCount.toLocaleString()} {resultLabel}
      </p>
    </div>
  );
}

export function DataListPagination({
  page,
  pageCount,
  pageSize,
  totalItems,
  startIndex,
  endIndex,
  onPageChange,
  onPageSizeChange,
  label = "records",
}: {
  page: number;
  pageCount: number;
  pageSize: number;
  totalItems: number;
  startIndex: number;
  endIndex: number;
  onPageChange: (page: number) => void;
  onPageSizeChange: (pageSize: number) => void;
  label?: string;
}) {
  if (totalItems === 0) return null;
  return (
    <nav aria-label={`${label} pagination`} className="flex flex-col gap-3 border-t pt-4 sm:flex-row sm:items-center sm:justify-between">
      <p className="text-sm text-muted-foreground" aria-live="polite">
        Showing <span className="font-medium tabular-nums text-foreground">{startIndex + 1}–{endIndex}</span> of <span className="font-medium tabular-nums text-foreground">{totalItems.toLocaleString()}</span> {label}
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <label className="flex items-center gap-2 text-sm text-muted-foreground">
          <span>Rows</span>
          <select
            value={pageSize}
            onChange={(event) => onPageSizeChange(Number(event.target.value))}
            aria-label={`Rows per page for ${label}`}
            className="h-11 rounded-lg border border-input bg-background px-2 text-sm text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            {[10, 25, 50, 100].map((size) => <option key={size} value={size}>{size}</option>)}
          </select>
        </label>
        <div className="flex items-center gap-1">
          <Button type="button" size="icon" variant="outline" className="h-11 w-11" onClick={() => onPageChange(1)} disabled={page <= 1} aria-label="First page"><ChevronsLeft aria-hidden="true" /></Button>
          <Button type="button" size="icon" variant="outline" className="h-11 w-11" onClick={() => onPageChange(page - 1)} disabled={page <= 1} aria-label="Previous page"><ChevronLeft aria-hidden="true" /></Button>
          <span className="min-w-20 px-2 text-center text-sm tabular-nums text-muted-foreground">Page {page} of {pageCount}</span>
          <Button type="button" size="icon" variant="outline" className="h-11 w-11" onClick={() => onPageChange(page + 1)} disabled={page >= pageCount} aria-label="Next page"><ChevronRight aria-hidden="true" /></Button>
          <Button type="button" size="icon" variant="outline" className="h-11 w-11" onClick={() => onPageChange(pageCount)} disabled={page >= pageCount} aria-label="Last page"><ChevronsRight aria-hidden="true" /></Button>
        </div>
      </div>
    </nav>
  );
}
