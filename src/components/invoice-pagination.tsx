import Link from "next/link";

type Props = {
  pathname: string;
  page: number;
  totalItems: number;
  pageSize?: number;
  customerId?: string;
};

export function InvoicePagination({
  pathname,
  page,
  totalItems,
  pageSize = 50,
  customerId,
}: Props) {
  const totalPages = Math.max(1, Math.ceil(totalItems / pageSize));
  const pageUrl = (target: number) => {
    const query = new URLSearchParams();
    if (customerId) query.set("customer", customerId);
    query.set("page", String(target));
    return `${pathname}?${query.toString()}`;
  };

  if (totalPages <= 1) return null;

  const previous = Math.max(1, page - 1);
  const next = Math.min(totalPages, page + 1);

  const linkClass =
    "rounded-lg border border-slate-200 px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50";

  return (
    <div className="flex flex-wrap items-center justify-between gap-4 border-t border-slate-100 px-6 py-4">
      <p className="text-sm text-slate-500">
        Page {page} of {totalPages} · {totalItems} invoices
      </p>

      <div className="flex items-center gap-2">
        {page > 1 ? (
          <Link href={pageUrl(previous)} className={linkClass}>
            Previous
          </Link>
        ) : (
          <span className="rounded-lg border border-slate-100 px-4 py-2 text-sm text-slate-300">
            Previous
          </span>
        )}

        {page < totalPages ? (
          <Link href={pageUrl(next)} className={linkClass}>
            Next
          </Link>
        ) : (
          <span className="rounded-lg border border-slate-100 px-4 py-2 text-sm text-slate-300">
            Next
          </span>
        )}
      </div>
    </div>
  );
}
