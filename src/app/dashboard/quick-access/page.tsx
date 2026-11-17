import Link from "next/link";
import {
  ArrowUpRight,
  Building2,
  FileSpreadsheet,
  Mail,
  BookOpen,
  ClipboardList,
  Users,
  LayoutDashboard,
  Home,
} from "lucide-react";

const links = [
  {
    title: "Dashboard",
    description: "Overview of receivables and recovery activity.",
    href: "/dashboard",
    icon: LayoutDashboard,
  },
  {
    title: "Follow-ups",
    description: "Manage overdue invoices, reminders, and recovery cases.",
    href: "/dashboard/follow-ups",
    icon: ClipboardList,
  },
  {
    title: "Customer Replies",
    description: "Review customer responses and manage replies awaiting attention.",
    href: "/dashboard/replies",
    icon: Mail,
  },
  {
    title: "Customers",
    description: "View customer accounts and outstanding balances.",
    href: "/dashboard/customers",
    icon: Users,
  },
  {
    title: "Import invoices",
    description: "Upload invoice data and update outstanding balances.",
    href: "/dashboard/import",
    icon: FileSpreadsheet,
  },
  {
    title: "Company email",
    description: "Connect Gmail and manage the sending mailbox.",
    href: "/dashboard/settings/email",
    icon: Mail,
  },
  {
    title: "Accounting",
    description: "Connect QuickBooks and manage accounting synchronization.",
    href: "/dashboard/settings/accounting",
    icon: BookOpen,
  },
  {
    title: "Company setup",
    description: "Access your organization's onboarding.",
    href: "/onboarding",
    icon: Building2,
  },
  {
    title: "Recensa website",
    description: "Return to the public homepage.",
    href: "/",
    icon: Home,
  },
];

export default function QuickAccessPage() {
  return (
    <main className="min-h-screen bg-[#f8fafc] px-5 py-12 text-slate-900 sm:px-10">
      <div className="mx-auto max-w-5xl">
        <div className="mb-10">
          <Link
            href="/dashboard"
            className="text-sm font-medium text-teal-700 hover:text-teal-900"
          >
            ← Back to dashboard
          </Link>

          <p className="mt-8 text-xs font-semibold uppercase tracking-[0.2em] text-teal-700">
            Recensa workspace
          </p>

          <h1 className="mt-3 text-4xl font-semibold tracking-tight">
            Quick Access
          </h1>

          <p className="mt-3 max-w-2xl text-slate-600">
            Everything you need to manage invoices, customers, collections,
            and company email in one place.
          </p>
        </div>

        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {links.map(({ title, description, href, icon: Icon }) => (
            <Link
              key={href}
              href={href}
              className="group rounded-2xl border border-slate-200 bg-white p-6 transition hover:border-teal-300 hover:shadow-md"
            >
              <div className="flex items-start justify-between">
                <div className="rounded-xl bg-teal-50 p-3 text-teal-700">
                  <Icon className="h-5 w-5" />
                </div>
                <ArrowUpRight className="h-4 w-4 text-slate-400 transition group-hover:text-teal-700" />
              </div>

              <h2 className="mt-6 text-lg font-semibold">{title}</h2>

              <p className="mt-2 text-sm leading-6 text-slate-500">
                {description}
              </p>
            </Link>
          ))}
        </div>

        <div className="mt-10 rounded-2xl border border-slate-200 bg-white p-6">
          <h2 className="font-semibold">Development workspace</h2>
          <p className="mt-2 text-sm text-slate-600">
            Use this page as your central navigation hub while Recensa is
            under development.
          </p>
        </div>
      </div>
    </main>
  );
}
